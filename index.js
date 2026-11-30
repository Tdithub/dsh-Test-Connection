/**
 * Model health — probes each watched provider/model route with the smallest
 * possible request (one user word, one output token) and keeps the result in
 * memory for the composer's model label to render as a coloured dot.
 *
 * Read-only with respect to the profile: it never writes settings, never
 * touches the patch, and never stores anything on disk.
 */

export const name = 'model-health'
export const inject = ['webServer']

const PACKAGE = 'dsh-plugin-model-health'

const DATA_PATH = '/model-health/data'
const WATCH_PATH = '/model-health/watch'
const TEST_PATH = '/model-health/test'

const PROBE_TEXT = 'ping'
const PROBE_MAX_TOKENS = 1
const PROBE_TIMEOUT_MS = 12000
const SLOW_MS = 2000
const DEFAULT_INTERVAL_MS = 300000
/** Total per-day probes. Split so the composer's current model keeps its own
 *  lane: 320/day covers one sample every 4.5 minutes for a full day, so opening
 *  the model list can no longer punch holes in the curve. */
const DAILY_PROBE_LIMIT = 480
const PRIORITY_DAILY_LIMIT = 320
const SHARED_DAILY_LIMIT = 160
const MIN_GAP_MS = 450
const MAX_WATCHED = 160
const WATCH_TTL_MS = 120000
/** Peak/off-peak: keep every sample of the last two days, bounded per route. */
const HISTORY_TTL_MS = 48 * 60 * 60 * 1000
const HISTORY_MAX_POINTS = 400
const HOURLY_BUCKETS = 24
const HOURLY_BUCKET_MS = 60 * 60 * 1000
/** Bound the payload: routes nobody is watching any more, but still carrying
 *  history, are kept only for the freshest ones. */
const MAX_STATES = 80

export function apply(ctx) {
  /** key -> { provider, model, state, latencyMs, firstMs, checkedAt, error, code, usage, history[] } */
  const routes = new Map()
  /** key -> { provider, model } everything the UI has asked about */
  const watching = new Map()
  /** the route the composer currently has selected, if the client told us */
  let priorityKey = null
  /** keys waiting for a probe */
  const queue = []
  const queued = new Set()
  let pumping = false
  let lastStart = 0
  let stopped = false
  /** Daily probe caps: the hard stop behind the cheapest-possible scheme. */
  let budgetDay = ''
  let budgetPriority = 0
  let budgetShared = 0

  /**
   * Two lanes. The current model samples on its own clock so the peak/off-peak
   * curve never develops holes because a model list was opened; every other
   * route shares the smaller lane.
   */
  function takeBudget(key) {
    const day = new Date().toDateString()
    if (day !== budgetDay) {
      budgetDay = day
      budgetPriority = 0
      budgetShared = 0
    }
    if (key && key === priorityKey) {
      if (budgetPriority >= PRIORITY_DAILY_LIMIT) return false
      budgetPriority += 1
      return true
    }
    if (budgetShared >= SHARED_DAILY_LIMIT) return false
    budgetShared += 1
    return true
  }

  const keyOf = (provider, model) => `${provider}\u0000${model}`

  /**
   * Append one sample to a route's ring and drop whatever fell out of the
   * window. Only successful probes count: a failure tells us nothing about
   * latency, and folding them in would make the curve lie.
   */
  function pushHistory(entry, result, now) {
    const points = Array.isArray(entry.history) ? entry.history : []
    if (result.state === 'ok' || result.state === 'slow') {
      points.push({
        at: now,
        latencyMs: result.latencyMs ?? null,
        firstMs: result.firstMs ?? null,
        state: result.state,
      })
    }
    const cutoff = now - HISTORY_TTL_MS
    while (points.length && points[0].at < cutoff) points.shift()
    while (points.length > HISTORY_MAX_POINTS) points.shift()
    return points
  }

  /**
   * Fold samples into the last 24 local hours, one bucket per hour, so the
   * client can draw peaks without receiving every sample. Averages carry `n`
   * so an hour built from a single probe can be told apart from a busy one.
   */
  function hourlySummary(points, now) {
    const buckets = new Array(HOURLY_BUCKETS).fill(null).map(() => ({ sum: 0, n: 0, fastest: 0, slowest: 0 }))
    const start = new Date(now)
    start.setHours(0, 0, 0, 0)
    const startMs = start.getTime()
    for (const point of points) {
      if (typeof point.at !== 'number' || point.at < startMs) continue
      const hour = Math.floor((point.at - startMs) / HOURLY_BUCKET_MS)
      if (hour < 0 || hour >= HOURLY_BUCKETS) continue
      const bucket = buckets[hour]
      const latency = typeof point.latencyMs === 'number' ? point.latencyMs : 0
      bucket.sum += latency
      bucket.n += 1
      if (point.firstMs != null && (bucket.fastest === 0 || point.firstMs < bucket.fastest)) bucket.fastest = point.firstMs
      if (latency > bucket.slowest) bucket.slowest = latency
    }
    return buckets.map((bucket, hour) => ({
      hour,
      n: bucket.n,
      avgMs: bucket.n ? Math.round(bucket.sum / bucket.n) : null,
      minFirstMs: bucket.fastest || null,
      maxMs: bucket.slowest || null,
    }))
  }

  /** The quietest and the busiest hour of today so far, by average latency. */
  function peakOffPeak(buckets) {
    const scored = buckets.filter((bucket) => bucket.n > 0 && bucket.avgMs != null)
    if (scored.length < 2) return { peak: null, offPeak: null }
    const sorted = [...scored].sort((a, b) => a.avgMs - b.avgMs)
    return { offPeak: sorted[0], peak: sorted[sorted.length - 1] }
  }

  function enqueue(provider, model, force) {
    if (!provider || !model) return
    const key = keyOf(provider, model)
    const known = routes.get(key)
    if (!force && known && Date.now() - known.checkedAt < DEFAULT_INTERVAL_MS) return
    if (queued.has(key)) return
    if (queue.length > 400) return
    queued.add(key)
    queue.push({ provider: String(provider), model: String(model) })
    void pump()
  }

  /** Bookkeeping only: keep a route on the host's attention without sampling
   *  it twice. `watch` adds the probe; the test route measures synchronously
   *  and must not also queue itself. */
  function markWatched(provider, model, priority) {
    if (!provider || !model) return false
    const key = keyOf(provider, model)
    if (priority) priorityKey = key
    const existing = watching.get(key)
    if (existing) {
      existing.seenAt = Date.now()
      return true
    }
    if (watching.size >= MAX_WATCHED) return false
    watching.set(key, { provider: String(provider), model: String(model), seenAt: Date.now() })
    return true
  }

  function watch(provider, model, priority) {
    if (!markWatched(provider, model, priority)) return
    enqueue(provider, model)
  }

  async function probe(provider, model) {
    const llm = ctx.get('llm')
    if (!llm || typeof llm.stream !== 'function') {
      return { state: 'unknown', latencyMs: null, error: 'llm-unavailable' }
    }
    const controller = new AbortController()
    const guard = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS)
    const startedAt = Date.now()
    let firstMs = null
    let usage = null
    let reason = null
    try {
      const stream = llm.stream({
        provider,
        model,
        maxTokens: PROBE_MAX_TOKENS,
        temperature: 0,
        signal: controller.signal,
        messages: [{ role: 'user', content: [{ type: 'text', text: PROBE_TEXT }] }],
      })
      for await (const chunk of stream) {
        if (firstMs === null) firstMs = Date.now() - startedAt
        if (chunk && chunk.type === 'usage') usage = chunk.usage || usage
        if (chunk && chunk.type === 'finish') {
          reason = chunk.reason || null
          break
        }
      }
      const latencyMs = Date.now() - startedAt
      const kind = reason && reason.kind
      if (kind === 'error' || kind === 'aborted') {
        const failure = (reason && reason.failure) || {}
        return {
          state: 'down',
          latencyMs,
          firstMs,
          usage,
          error: failure.message || kind,
          code: failure.code || kind,
        }
      }
      return { state: latencyMs <= SLOW_MS ? 'ok' : 'slow', latencyMs, firstMs, usage }
    } catch (error) {
      const latencyMs = Date.now() - startedAt
      const aborted = controller.signal.aborted
      return {
        state: 'down',
        latencyMs,
        firstMs,
        error: aborted ? 'timeout' : String((error && error.message) || error),
      }
    } finally {
      clearTimeout(guard)
    }
  }

  async function pump() {
    if (pumping) return
    pumping = true
    try {
      while (!stopped && queue.length) {
        const item = queue.shift()
        const key = keyOf(item.provider, item.model)
        queued.delete(key)
        if (!takeBudget(key)) {
          queue.length = 0
          break
        }
        const wait = MIN_GAP_MS - (Date.now() - lastStart)
        if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait))
        lastStart = Date.now()
        const result = await probe(item.provider, item.model)
        const previous = routes.get(key) || {}
        const now = Date.now()
        routes.set(key, {
          provider: item.provider,
          model: item.model,
          modelName: previous.modelName,
          checkedAt: now,
          ...result,
          history: pushHistory(previous, result, now),
        })
      }
    } finally {
      pumping = false
    }
  }

  function tick() {
    const now = Date.now()
    for (const [key, entry] of watching) {
      if (now - entry.seenAt > WATCH_TTL_MS) {
        watching.delete(key)
        continue
      }
      const known = routes.get(key)
      if (!known || now - known.checkedAt >= DEFAULT_INTERVAL_MS) {
        enqueue(entry.provider, entry.model)
      }
    }
  }

  function readClientEntry(sample) {
    try {
      const clientModules = ctx.get('clientModules')
      if (!clientModules || typeof clientModules.graph !== 'function') {
        return { state: 'no-service' }
      }
      const graph = clientModules.graph()
      const entries = (graph && graph.entries) || []
      const mine = entries.find((entry) => entry && entry.id === PACKAGE)
      const result = mine
        ? { state: 'registered', url: mine.url, rev: mine.rev, immediately: !!mine.immediately }
        : { state: 'not-in-graph' }
      if (sample === 'all') {
        result.entries = entries.map((entry) => ({
          id: (entry && entry.id) || '',
          url: (entry && entry.url) || '',
          rev: (entry && entry.rev) || '',
          immediately: !!(entry && entry.immediately),
        }))
        result.total = entries.length
      } else if (sample) {
        result.bootUrls = entries.slice(0, 6).map((entry) => (entry && entry.url) || '')
        result.total = entries.length
      }
      return result
    } catch (error) {
      return { state: 'error', error: String((error && error.message) || error) }
    }
  }

  function snapshot(sample, detail) {
    const now = Date.now()
    /** A route is worth reporting while it is on screen, or while it still
     *  carries fresh history — closing the model list must not erase the curve. */
    const rows = []
    for (const [key, entry] of routes) {
      // `tick()` only runs every five seconds, so a just-expired watch entry
      // must not count as live here: judge the TTL inline, otherwise a route
      // that left the screen would still be reported as watched for seconds.
      const watchedEntry = watching.get(key)
      const live =
        (watchedEntry && now - watchedEntry.seenAt <= WATCH_TTL_MS) || key === priorityKey
      const history = Array.isArray(entry.history) ? entry.history : []
      const fresh = history.length && now - history[history.length - 1].at <= HISTORY_TTL_MS
      if (!live && !fresh) continue
      rows.push({ key, entry, history, live })
    }
    rows.sort((a, b) => (b.entry.checkedAt || 0) - (a.entry.checkedAt || 0))
    const kept = rows.slice(0, MAX_STATES)

    const states = []
    for (const { key, entry, history, live } of kept) {
      const wantsDetail = !!detail && key === detail
      const hourly = wantsDetail ? hourlySummary(history, now) : null
      const row = {
        provider: entry.provider,
        model: entry.model,
        state: entry.state,
        latencyMs: entry.latencyMs ?? null,
        firstMs: entry.firstMs ?? null,
        checkedAt: entry.checkedAt,
        error: entry.error ?? null,
        code: entry.code ?? null,
        usage: entry.usage ?? null,
        watched: !!live,
        samples: history.length,
        windowMs: HISTORY_TTL_MS,
      }
      if (wantsDetail) {
        row.hourly = hourly
        const extremes = peakOffPeak(hourly)
        row.peak = extremes.peak
        row.offPeak = extremes.offPeak
        // The raw ring stays available so the client can draw a finer curve
        // than the hourly fold allows.
        row.recent = history.slice(-96)
      }
      states.push(row)
    }
    let checked = 0
    for (const entry of states) if (entry.state === 'ok' || entry.state === 'slow' || entry.state === 'down') checked += 1
    return {
      at: now,
      intervalMs: DEFAULT_INTERVAL_MS,
      probesToday: budgetPriority + budgetShared,
      probesPriority: budgetPriority,
      probesShared: budgetShared,
      probeLimit: DAILY_PROBE_LIMIT,
      priorityLimit: PRIORITY_DAILY_LIMIT,
      sharedLimit: SHARED_DAILY_LIMIT,
      priority: priorityKey
        ? { provider: watching.get(priorityKey)?.provider || null, model: watching.get(priorityKey)?.model || null }
        : null,
      probe: { text: PROBE_TEXT, maxTokens: PROBE_MAX_TOKENS, timeoutMs: PROBE_TIMEOUT_MS, slowMs: SLOW_MS },
      watched: watching.size,
      checked,
      states,
      client: readClientEntry(sample),
    }
  }

  function send(res, status, body) {
    const text = JSON.stringify(body)
    res.statusCode = status
    res.setHeader('content-type', 'application/json; charset=utf-8')
    res.setHeader('cache-control', 'no-store')
    res.end(text)
  }

  async function readJson(req) {
    const chunks = []
    let size = 0
    for await (const chunk of req) {
      size += chunk.length
      if (size > 256 * 1024) throw new Error('payload too large')
      chunks.push(chunk)
    }
    if (!chunks.length) return {}
    try {
      return JSON.parse(Buffer.concat(chunks).toString('utf8'))
    } catch {
      return {}
    }
  }

  const dataRoute = {
    kind: 'exact',
    path: DATA_PATH,
    async handler(req, res) {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        send(res, 405, { error: 'method-not-allowed' })
        return
      }
      if (req.method === 'HEAD') {
        res.statusCode = 204
        res.end()
        return
      }
      const url = new URL(req.url || '/', 'http://localhost')
      if (url.searchParams.get('refresh') === '1') {
        for (const entry of watching.values()) enqueue(entry.provider, entry.model, true)
      }
      const sampleParam = url.searchParams.get('sample')
      const sample = sampleParam === '1' ? '1' : sampleParam === 'all' ? 'all' : null
      // `?detail=<provider>%00<model>` asks for that route's folded curve plus
      // its raw recent ring; without it the payload stays one line per route.
      const detailParam = url.searchParams.get('detail')
      const detail = detailParam ? String(detailParam) : null
      send(res, 200, snapshot(sample, detail))
    },
  }

  const watchRoute = {
    kind: 'exact',
    path: WATCH_PATH,
    async handler(req, res) {
      if (req.method !== 'POST') {
        send(res, 405, { error: 'method-not-allowed' })
        return
      }
      let body = {}
      try {
        body = await readJson(req)
      } catch {
        send(res, 413, { error: 'payload-too-large' })
        return
      }
      const list = Array.isArray(body.routes) ? body.routes : [body]
      let added = 0
      for (const item of list) {
        if (!item || !item.provider || !item.model) continue
        // The composer chip registers itself as `priority`: that route samples
        // on its own lane so opening a model list cannot starve its curve.
        watch(item.provider, item.model, !!item.priority)
        added += 1
      }
      send(res, 200, { ok: true, watching: added, total: watching.size })
    },
  }

  const testRoute = {
    kind: 'exact',
    path: TEST_PATH,
    async handler(req, res) {
      if (req.method !== 'POST') {
        send(res, 405, { error: 'method-not-allowed' })
        return
      }
      let body = {}
      try {
        body = await readJson(req)
      } catch {
        send(res, 413, { error: 'payload-too-large' })
        return
      }
      const provider = String(body.provider || '')
      const model = String(body.model || '')
      if (!provider || !model) {
        send(res, 400, { error: 'provider-and-model-required' })
        return
      }
      markWatched(provider, model)
      lastStart = Date.now()
      const result = await probe(provider, model)
      const key = keyOf(provider, model)
      const previous = routes.get(key) || {}
      // A successful probe must clear the previous failure fields: spreading
      // `previous` after `result` would keep a stale `code`/`error` forever.
      const now = Date.now()
      const entry = { provider, model, modelName: previous.modelName, checkedAt: now, ...result }
      entry.history = pushHistory(previous, result, now)
      routes.set(key, entry)
      send(res, 200, {
        provider,
        model,
        state: entry.state,
        latencyMs: entry.latencyMs ?? null,
        firstMs: entry.firstMs ?? null,
        checkedAt: entry.checkedAt,
        error: entry.error ?? null,
        code: entry.code ?? null,
        usage: entry.usage ?? null,
      })
    },
  }

  ctx.effect(() => {
    const disposeRoutes = [
      ctx.webServer.register(dataRoute),
      ctx.webServer.register(watchRoute),
      ctx.webServer.register(testRoute),
    ]
    const timer = setInterval(() => {
      if (!stopped) tick()
    }, 5000)
    if (timer.unref) timer.unref()
    return () => {
      stopped = true
      clearInterval(timer)
      for (const dispose of disposeRoutes) {
        try {
          dispose()
        } catch {
          // route already gone
        }
      }
    }
  })

  // Seed with the model the composer currently has selected, when a default is
  // exposed. Failure is fine: the client will watch itself as it renders.
  const defaults = ctx.get('agentDefaultModel')
  if (defaults && typeof defaults.currentSelection === 'function') {
    try {
      const selection = defaults.currentSelection()
      const provider = selection && (selection.provider || (selection.route && selection.route.provider))
      const model = selection && (selection.model || (selection.route && selection.route.model))
      if (provider && model) watch(provider, model, true)
    } catch {
      // no selection yet
    }
  }
}
