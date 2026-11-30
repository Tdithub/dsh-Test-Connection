// Offline test for the host half: drives the real routes with a fake ctx and a
// stubbed clock, then asserts the peak/off-peak history ring, the hourly fold,
// the two probe-budget lanes, and the window expiry. Nothing here touches disk
// or the network.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dirname, join } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
const indexPath = join(here, '..', 'index.js')
const source = readFileSync(indexPath, 'utf8')
const mod = await import(pathToFileURL(indexPath).href)

const RealDateNow = Date.now
let fakeNow = RealDateNow()
function setNow(value) {
  fakeNow = value
  Date.now = () => fakeNow
}
function restoreNow() {
  fakeNow = RealDateNow()
  Date.now = RealDateNow
}
setNow(fakeNow)

/** Today at local hour:minute — the fold is anchored to local midnight. */
function localHour(hour, minute = 30) {
  const d = new Date(fakeNow)
  d.setHours(hour, minute, 0, 0)
  return d.getTime()
}

/** Let every pending microtask chain (the whole pump loop) settle. */
const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

const KEY_SEP = '\u0000'
const routeKey = (provider, model) => provider + KEY_SEP + model

/**
 * Fake harness context. `latencies` is consumed one entry per probe; a value
 * that is an Error makes that probe fail instead of succeed. Values double as
 * the clock advance, so a probe ≥ 450ms keeps the pump's MIN_GAP wait at zero.
 */
function makeCtx({ latencies, selection } = {}) {
  const routes = new Map()
  const effects = []
  let cursor = 0
  const llm = {
    stream() {
      const next = latencies[cursor++ % latencies.length]
      if (next instanceof Error) throw next
      fakeNow += next
      return {
        async *[Symbol.asyncIterator]() {
          yield { type: 'usage', usage: { input: 12, output: 1 } }
          yield { type: 'finish', reason: { kind: 'stop' } }
        },
      }
    },
  }
  const agentDefaultModel = selection
    ? { currentSelection: () => ({ provider: selection.provider, model: selection.model }) }
    : undefined
  return {
    routes,
    effects,
    get(name) {
      if (name === 'llm') return llm
      if (name === 'agentDefaultModel') return agentDefaultModel
      return undefined
    },
    webServer: {
      register(route) {
        routes.set(route.path, route)
        return () => routes.delete(route.path)
      },
    },
    effect(fn) {
      effects.push(fn())
    },
  }
}

async function call(ctx, path, { method = 'GET', url = path, body } = {}) {
  const route = ctx.routes.get(path)
  assert.ok(route, 'route registered: ' + path)
  const payload = body == null ? null : Buffer.from(JSON.stringify(body))
  const req = {
    method,
    url,
    async *[Symbol.asyncIterator]() {
      if (payload) yield payload
    },
  }
  let status = 0
  let text = ''
  const res = {
    setHeader() {},
    end(value) {
      text = value == null ? '' : String(value)
    },
    get statusCode() {
      return status
    },
    set statusCode(value) {
      status = value
    },
  }
  await route.handler(req, res)
  return { status, json: text ? JSON.parse(text) : null }
}

function rowOf(snapshot, provider, model) {
  const key = routeKey(provider, model)
  return snapshot.json.states.find((item) => routeKey(item.provider, item.model) === key)
}

function teardown(ctx) {
  for (const dispose of ctx.effects) {
    try {
      dispose()
    } catch {
      // route already gone
    }
  }
  restoreNow()
}

// ------------------------------------------------ history ring + hourly fold
{
  const hours = [8, 9, 10, 11, 14, 16, 20, 22]
  const latencies = [500, 600, 800, 900, 1400, 2600, 5100, 8100]
  setNow(localHour(12, 0))
  const ctx = makeCtx({ latencies })
  mod.apply(ctx)

  for (const hour of hours) {
    setNow(localHour(hour, 30))
    const res = await call(ctx, '/model-health/test', {
      method: 'POST',
      body: { provider: 'fake', model: 'route-a' },
    })
    assert.equal(res.status, 200, 'probe accepted at hour ' + hour)
  }

  // Stay inside the watch TTL: the route is still on screen here, so it must
  // be reported as watched. The history-window survivor case is tested below.
  setNow(fakeNow + 60_000)
  const key = routeKey('fake', 'route-a')
  const detailed = await call(ctx, '/model-health/data', {
    url: '/model-health/data?detail=' + encodeURIComponent(key),
  })
  assert.equal(detailed.status, 200)
  const row = rowOf(detailed, 'fake', 'route-a')
  assert.ok(row, 'route present in snapshot')
  assert.equal(row.hourly.length, 24, 'one bucket per local hour')
  assert.equal(row.samples, hours.length, 'every successful probe became a sample')
  assert.equal(row.windowMs, 48 * 60 * 60 * 1000, 'two-day window reported')
  hours.forEach((hour, index) => {
    assert.equal(row.hourly[hour].n, 1, 'bucket ' + hour + ' holds one sample')
    assert.equal(row.hourly[hour].avgMs, latencies[index], 'bucket ' + hour + ' averaged its own latency')
  })
  for (const hour of [0, 1, 7, 12, 13, 23]) {
    assert.equal(row.hourly[hour].n, 0, 'bucket ' + hour + ' stays empty')
    assert.equal(row.hourly[hour].avgMs, null, 'empty bucket reports no average, not zero')
  }
  assert.equal(row.offPeak.hour, 8, 'off-peak is the fastest hour of the day')
  assert.equal(row.offPeak.avgMs, 500)
  assert.equal(row.peak.hour, 22, 'peak is the slowest hour of the day')
  assert.equal(row.peak.avgMs, 8100)
  assert.equal(row.recent.length, hours.length, 'detail hands back the raw ring')
  assert.equal(row.recent[0].latencyMs, 500, 'ring keeps chronological order')
  assert.equal(row.watched, true, 'a watched route is reported watched')

  // Without ?detail the payload stays one thin line per route.
  const plain = await call(ctx, '/model-health/data')
  const thin = rowOf(plain, 'fake', 'route-a')
  assert.ok(thin, 'route still listed without detail')
  assert.equal(thin.hourly, undefined, 'no fold unless asked for')
  assert.equal(thin.recent, undefined, 'no ring unless asked for')
  assert.equal(thin.samples, hours.length, 'sample count is always reported')

  // Both lanes are visible, and they add up to the advertised ceiling.
  assert.equal(plain.json.priorityLimit + plain.json.sharedLimit, plain.json.probeLimit)
  assert.equal(typeof plain.json.probesPriority, 'number')
  assert.equal(typeof plain.json.probesShared, 'number')

  teardown(ctx)
  console.log('history ring + hourly fold OK')
}

// ----------------------------------------------- failures are not samples
{
  setNow(localHour(12, 0))
  const ctx = makeCtx({ latencies: [new Error('upstream exploded')] })
  mod.apply(ctx)
  const res = await call(ctx, '/model-health/test', {
    method: 'POST',
    body: { provider: 'fake', model: 'broken' },
  })
  assert.equal(res.json.state, 'down', 'failure graded down')
  const snapshot = await call(ctx, '/model-health/data', {
    url: '/model-health/data?detail=' + encodeURIComponent(routeKey('fake', 'broken')),
  })
  const row = rowOf(snapshot, 'fake', 'broken')
  assert.equal(row.samples, 0, 'a failed probe contributes no latency sample')
  assert.equal(row.state, 'down', 'the dot still reports the failure')
  assert.equal(row.error, 'upstream exploded', 'the reason is carried through')
  assert.deepEqual(
    row.hourly.map((bucket) => bucket.n),
    new Array(24).fill(0),
    'no hour is polluted by a failed probe',
  )
  teardown(ctx)
  console.log('failed probes stay out of the curve OK')
}

// ------------------------------------------ curve outlives the on-screen watch
{
  setNow(localHour(15, 0))
  const ctx = makeCtx({ latencies: [500] })
  mod.apply(ctx)
  await call(ctx, '/model-health/test', { method: 'POST', body: { provider: 'fake', model: 'ephemeral' } })
  const whileWatched = await call(ctx, '/model-health/data')
  const key = routeKey('fake', 'ephemeral')
  assert.ok(rowOf(whileWatched, 'fake', 'ephemeral'), 'listed while watched')

  // Past the watch TTL but inside the history window: the route must survive on
  // the strength of its curve alone, and must not claim to be watched.
  setNow(fakeNow + 10 * 60 * 1000)
  const afterWatch = await call(ctx, '/model-health/data')
  const survivor = rowOf(afterWatch, 'fake', 'ephemeral')
  assert.ok(survivor, 'route keeps its history after leaving the screen')
  assert.equal(survivor.watched, false, 'and is honestly marked as no longer watched')

  // Past the two-day window: dropped entirely, so the Map cannot grow forever.
  setNow(fakeNow + 49 * 60 * 60 * 1000)
  const expired = await call(ctx, '/model-health/data')
  assert.ok(!rowOf(expired, 'fake', 'ephemeral'), 'history older than the window is dropped')
  teardown(ctx)
  console.log('watch expiry vs history window OK')
}

// ------------------------------------------- the chip lane cannot be starved
{
  // 1 priority route + 159 list routes = exactly MAX_WATCHED.
  setNow(localHour(9, 0))
  const ctx = makeCtx({ latencies: [500] })
  mod.apply(ctx) // seeds the priority route from agentDefaultModel

  const others = []
  for (let i = 0; i < 159; i += 1) others.push({ provider: 'fake', model: 'list-' + i })
  const watchRes = await call(ctx, '/model-health/watch', {
    method: 'POST',
    body: { routes: [{ provider: 'fake', model: 'chip', priority: true }, ...others] },
  })
  assert.equal(watchRes.json.total, 160, 'both lanes share the watched-route cap')

  // Round one: registering 160 routes queues 160 probes — 1 on the chip's lane,
  // 159 on the shared lane.
  await flush()
  await flush()
  const roundOne = await call(ctx, '/model-health/data')
  assert.equal(roundOne.json.probesPriority, 1, 'the chip consumed its own lane')
  assert.equal(roundOne.json.probesShared, 159, 'the list consumed the shared lane')

  // Round two: the shared lane is spent (159 + the one leftover unit = 160) but
  // the chip lane is nowhere near its 320, so the current model keeps sampling
  // while the list goes dry.
  await call(ctx, '/model-health/data', { url: '/model-health/data?refresh=1' })
  await flush()
  await flush()
  const roundTwo = await call(ctx, '/model-health/data')
  assert.equal(roundTwo.json.probesShared, 160, 'the shared lane stops at its own cap')
  assert.equal(roundTwo.json.probesPriority, 2, 'the chip lane keeps going')
  // The snapshot only carries the freshest MAX_STATES routes, so assert the
  // shape rather than a count: the chip was re-probed (it has its own lane),
  // and at most one list route joined it — whichever took the last shared unit.
  // Nothing may exceed its lane's ceiling.
  const chip = rowOf(roundTwo, 'fake', 'chip')
  assert.ok(chip, 'the freshly probed chip survives the snapshot cap')
  assert.equal(chip.samples, 2, 'the current model still sampled after the list ran dry')
  const doubled = roundTwo.json.states.filter((item) => item.samples === 2)
  assert.ok(doubled.length >= 1 && doubled.length <= 2, 'at most the leftover route joins the chip')
  assert.ok(doubled.every((item) => item.model === 'chip' || item.model.startsWith('list-')))
  assert.ok(roundTwo.json.states.every((item) => item.samples <= 2), 'nothing sampled past the lane caps')
  assert.equal(roundTwo.json.priority.model, 'chip', 'the priority route is reported')
  teardown(ctx)
  console.log('priority budget lane OK')
}

// --------------------------------------------------------- source contracts
{
  const text = source
  assert.match(text, /PRIORITY_DAILY_LIMIT = 320/, 'priority lane keeps its own budget')
  assert.match(text, /SHARED_DAILY_LIMIT = 160/, 'shared lane budget')
  assert.match(text, /HISTORY_TTL_MS = 48 \* 60 \* 60 \* 1000/, 'two-day history window')
  assert.match(text, /HISTORY_MAX_POINTS = 400/, 'bounded ring per route')
  assert.match(text, /takeBudget\(key\)/, 'the budget is chosen per lane, not globally')
  assert.match(text, /history: pushHistory\(previous, result, now\)/, 'pump appends to the ring')
  assert.match(text, /entry\.history = pushHistory\(previous, result, now\)/, 'the test route appends too')
  assert.match(text, /row\.hourly = hourly/, 'detail hands back the fold')
  assert.match(text, /row\.recent = history\.slice\(-96\)/, 'detail hands back a bounded ring')
  assert.match(text, /if \(priority\) priorityKey = key/, 'the chip can claim the priority lane')
  assert.match(text, /now - watchedEntry\.seenAt <= WATCH_TTL_MS/, 'snapshot judges the watch TTL inline')
  // Still a read-only citizen: nothing on disk, no profile writes.
  assert.doesNotMatch(text, /writeFile|appendFile|mkdir|node:fs/, 'nothing written to disk')
  console.log('host wiring assertions OK')
}

console.log('host history tests OK')
