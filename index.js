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
const DAILY_PROBE_LIMIT = 400
const MIN_GAP_MS = 450
const MAX_WATCHED = 160
const WATCH_TTL_MS = 120000

export function apply(ctx) {
  /** key -> { provider, model, state, latencyMs, firstMs, checkedAt, error, code, usage } */
  const routes = new Map()
  /** key -> { provider, model } everything the UI has asked about */
  const watching = new Map()
  /** keys waiting for a probe */
  const queue = []
  const queued = new Set()
  let pumping = false
  let lastStart = 0
  let stopped = false
  /** Daily probe cap: the hard stop behind the cheapest-possible scheme. */
  let budgetDay = ''
  let budgetUsed = 0

  function takeBudget() {
    const day = new Date().toDateString()
    if (day !== budgetDay) {
      budgetDay = day
      budgetUsed = 0
    }
    if (budgetUsed >= DAILY_PROBE_LIMIT) return false
    budgetUsed += 1
    return true
  }

  const keyOf = (provider, model) => `${provider}\u0000${model}`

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

  function watch(provider, model) {
    if (!provider || !model) return
    const key = keyOf(provider, model)
    const existing = watching.get(key)
    if (existing) {
      existing.seenAt = Date.now()
    } else {
      if (watching.size >= MAX_WATCHED) return
      watching.set(key, { provider: String(provider), model: String(model), seenAt: Date.now() })
    }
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
        if (!takeBudget()) {
          queue.length = 0
          break
        }
        const wait = MIN_GAP_MS - (Date.now() - lastStart)
        if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait))
        lastStart = Date.now()
        const result = await probe(item.provider, item.model)
        const previous = routes.get(key) || {}
        routes.set(key, {
          provider: item.provider,
          model: item.model,
          modelName: previous.modelName,
          checkedAt: Date.now(),
          ...result,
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

  function snapshot(sample) {
    const states = []
    for (const [key, entry] of routes) {
      if (!watching.has(key)) continue
      states.push({
        provider: entry.provider,
        model: entry.model,
        state: entry.state,
        latencyMs: entry.latencyMs ?? null,
        firstMs: entry.firstMs ?? null,
        checkedAt: entry.checkedAt,
        error: entry.error ?? null,
        code: entry.code ?? null,
        usage: entry.usage ?? null,
      })
    }
    let checked = 0
    for (const entry of states) if (entry.state === 'ok' || entry.state === 'slow' || entry.state === 'down') checked += 1
    return {
      at: Date.now(),
      intervalMs: DEFAULT_INTERVAL_MS,
      probesToday: budgetUsed,
      probeLimit: DAILY_PROBE_LIMIT,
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
      send(res, 200, snapshot(sample))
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
        watch(item.provider, item.model)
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
      watch(provider, model)
      lastStart = Date.now()
      const result = await probe(provider, model)
      const key = keyOf(provider, model)
      const previous = routes.get(key) || {}
      // A successful probe must clear the previous failure fields: spreading
      // `previous` after `result` would keep a stale `code`/`error` forever.
      const entry = { provider, model, modelName: previous.modelName, checkedAt: Date.now(), ...result }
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
      if (provider && model) watch(provider, model)
    } catch {
      // no selection yet
    }
  }
}
