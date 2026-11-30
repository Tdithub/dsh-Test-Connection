/**
 * Client half: one coloured dot in front of the model name — in the composer's
 * model chip and in every row of the model list — plus the probe hint.
 *
 * The dot is the only visible surface, so it stays silent while it has nothing
 * to say (grey until the first probe lands).
 */

window.__ModuleLoader__.load({
  id: 'dsh-plugin-model-health',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useEffect, useState } = React

    const DATA_URL = '/model-health/data'
    const WATCH_URL = '/model-health/watch'
    const POLL_MS = 12000
    const COLORS = { ok: '#34d399', slow: '#f59e0b', down: '#f87171', unknown: '#94a3b8' }
    /** Same threshold the host uses to grade a probe (index.js SLOW_MS). */
    const SLOW_MS = 2000
    // Tone palette for the catalog badge, which a contribution replaces along
    // with the name (so it has to be re-created here).
    const TONES = {
      info: '#60a5fa',
      accent: '#a78bfa',
      success: '#34d399',
      warning: '#f59e0b',
      danger: '#f87171',
      neutral: '#94a3b8',
    }

    function tint(hex, alpha) {
      const value = String(hex || '').replace('#', '')
      if (value.length !== 6) return `rgba(148, 163, 184, ${alpha})`
      const r = parseInt(value.slice(0, 2), 16)
      const g = parseInt(value.slice(2, 4), 16)
      const b = parseInt(value.slice(4, 6), 16)
      return `rgba(${r}, ${g}, ${b}, ${alpha})`
    }

    const store = { map: new Map(), at: 0, error: null, fetched: false }
    const listeners = new Set()
    const mounted = new Map()
    /** the route whose peak/off-peak panel is open, or null */
    const panel = { route: null }
    const panelListeners = new Set()
    let probeRows = 0
    let stopTimer = null
    let pollTimer = null
    let inflight = false
    let heartbeatAt = 0
    // A hidden page keeps no route alive: without polling there is no
    // heartbeat, and the host lets the route expire after two minutes.
    let visible = !(typeof document !== 'undefined' && document.hidden)

    const keyOf = (provider, model) => `${provider}\u0000${model}`

    function prefersZh() {
      try {
        const lang = (document && document.documentElement && document.documentElement.lang) || ''
        if (lang) return String(lang).toLowerCase().indexOf('zh') === 0
        return String((navigator && navigator.language) || '').toLowerCase().indexOf('zh') === 0
      } catch {
        return false
      }
    }

    function emit() {
      for (const fn of [...listeners]) {
        try {
          fn()
        } catch {
          // a listener went away mid-emit
        }
      }
    }

    async function refresh() {
      if (inflight) return
      inflight = true
      try {
        const res = await fetch(DATA_URL, { cache: 'no-store', credentials: 'same-origin' })
        if (!res.ok) throw new Error('http ' + res.status)
        const body = await res.json()
        const next = new Map()
        for (const item of (body && body.states) || []) {
          if (!item || !item.provider || !item.model) continue
          next.set(keyOf(item.provider, item.model), item)
        }
        store.map = next
        store.at = (body && body.at) || Date.now()
        store.error = null
        store.fetched = true
      } catch (error) {
        store.error = String((error && error.message) || error)
      } finally {
        inflight = false
        emit()
        heartbeat()
      }
    }

    function startPolling() {
      if (pollTimer !== null) return
      if (!visible) return
      pollTimer = setInterval(() => {
        void refresh()
      }, POLL_MS)
      void refresh()
    }

    function stopPolling() {
      if (pollTimer === null) return
      clearInterval(pollTimer)
      pollTimer = null
    }

    /**
     * Probing is tied to an open model list: rows keep the host's attention on
     * their route, and the moment the list closes the routes are left to expire
     * (the host drops anything it has not heard about for two minutes). The
     * composer chip only ever displays what the last list left behind.
     */
    function enterProbe() {
      probeRows += 1
      if (stopTimer !== null) {
        clearTimeout(stopTimer)
        stopTimer = null
      }
      if (probeRows === 1) startPolling()
    }

    function leaveProbe() {
      probeRows = Math.max(0, probeRows - 1)
      if (probeRows > 0) return
      if (stopTimer !== null) clearTimeout(stopTimer)
      // Let the last probes land so the chip shows their result after closing.
      stopTimer = setTimeout(() => {
        stopTimer = null
        if (probeRows === 0) stopPolling()
      }, 9000)
    }

    function watchRoutes(routes) {
      if (!routes.length) return
      heartbeatAt = Date.now()
      void fetch(WATCH_URL, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ routes }),
      }).catch(() => {})
    }

    /** Re-assert every route currently on screen; the host drops quiet ones. */
    function heartbeat() {
      if (!mounted.size) return
      if (Date.now() - heartbeatAt < 5000) return
      watchRoutes([...mounted.values()])
    }

    function useStatus(provider, model) {
      const key = keyOf(provider, model)
      const [entry, setEntry] = useState(() => store.map.get(key) || null)
      useEffect(() => {
        const read = () => setEntry(store.map.get(key) || null)
        listeners.add(read)
        read()
        return () => {
          listeners.delete(read)
        }
      }, [key])
      return entry
    }

    function emitPanel() {
      for (const fn of [...panelListeners]) {
        try {
          fn()
        } catch {
          // a listener went away mid-emit
        }
      }
    }

    function openPanel(provider, model) {
      const next = panel.route && panel.route.provider === provider && panel.route.model === model
        ? null
        : { provider, model }
      panel.route = next
      emitPanel()
    }

    function closePanel() {
      if (!panel.route) return
      panel.route = null
      emitPanel()
    }

    function usePanelRoute() {
      const [route, setRoute] = useState(() => panel.route)
      useEffect(() => {
        const read = () => setRoute(panel.route)
        panelListeners.add(read)
        read()
        return () => {
          panelListeners.delete(read)
        }
      }, [])
      return route
    }

    /**
     * The curve is asked for on demand: `?detail=<provider>\0<model>` makes the
     * host fold that route's ring into 24 hourly buckets and hand back the raw
     * samples too. Nothing is polled while the panel is closed.
     */
    function useRouteDetail(route) {
      const [detail, setDetail] = useState(null)
      const key = route ? keyOf(route.provider, route.model) : null
      useEffect(() => {
        if (!key) {
          setDetail(null)
          return undefined
        }
        let alive = true
        let timer = null
        const load = async () => {
          try {
            const res = await fetch(DATA_URL + '?detail=' + encodeURIComponent(key), {
              cache: 'no-store',
              credentials: 'same-origin',
            })
            if (!res.ok) throw new Error('http ' + res.status)
            const body = await res.json()
            if (!alive) return
            const row = ((body && body.states) || []).find(
              (item) => item && keyOf(item.provider, item.model) === key,
            )
            setDetail(row || null)
          } catch {
            if (alive) setDetail(null)
          }
        }
        void load()
        // Keep the curve live while it is on screen, but far slower than the
        // dot's own poll: the panel is a reading surface, not a dashboard.
        timer = setInterval(() => void load(), 30000)
        return () => {
          alive = false
          if (timer !== null) clearInterval(timer)
        }
      }, [key])
      return detail
    }

    function shortMs(value) {
      if (typeof value !== 'number' || !isFinite(value)) return ''
      if (value < 1000) return Math.round(value) + 'ms'
      return (value / 1000).toFixed(value < 10000 ? 1 : 0) + 's'
    }

    function describe(state, entry) {
      const zh = prefersZh()
      const ms = shortMs(entry && entry.latencyMs)
      if (state === 'ok') return zh ? `连接良好${ms ? ' · ' + ms : ''}` : `Connected${ms ? ' · ' + ms : ''}`
      if (state === 'slow') return zh ? `信号偏弱${ms ? ' · ' + ms : ''}` : `Slow${ms ? ' · ' + ms : ''}`
      if (state === 'down') {
        const why = entry && entry.error ? String(entry.error) : ''
        const clipped = why.length > 60 ? why.slice(0, 57) + '…' : why
        if (zh) return `连接断开${clipped ? ' · ' + clipped : ''}`
        return `Disconnected${clipped ? ' · ' + clipped : ''}`
      }
      return zh ? '尚未检测连接' : 'Connection not checked yet'
    }

    function badgeText(badge) {
      if (!badge || !badge.text) return ''
      const text = badge.text
      if (typeof text === 'string') return text
      if (typeof text === 'object') {
        const zh = prefersZh()
        return (zh ? text.zh || text['zh-CN'] || text['zh-TW'] : text.en) || text.en || ''
      }
      return ''
    }

    function Dot(props) {
      const provider = (props && props.provider) || {}
      const model = (props && props.model) || {}
      const providerId = provider.id == null ? '' : String(provider.id)
      const modelId = model.id == null ? (model.name == null ? '' : String(model.name)) : String(model.id)
      const entry = useStatus(providerId, modelId)
      const placement = (props && props.placement) || 'trigger'
      // The chip keeps the selected model under watch; opening the list puts
      // every row on watch too, so the whole list is probed together. The host
      // skips anything measured within the last five minutes, so re-opening a
      // list is free.
      const probing = placement === 'trigger' || placement === 'menu' || placement === 'option'

      useEffect(() => {
        const key = keyOf(providerId, modelId)
        if (!providerId || !modelId || !probing) return undefined
        mounted.set(key, { provider: providerId, model: modelId, priority: placement === 'trigger' })
        enterProbe()
        if (visible) watchRoutes([{ provider: providerId, model: modelId, priority: placement === 'trigger' }])
        return () => {
          if (mounted.get(key)) mounted.delete(key)
          leaveProbe()
        }
      }, [providerId, modelId, probing, placement])

      const state = (entry && entry.state) || 'unknown'
      const title = describe(state, entry) + (prefersZh() ? ' · 点击查看谷峰' : ' · click for peaks')
      const name = String(model.name || model.id || '')
      const badge = badgeText(model.badge)

      const dot = h('span', {
        key: 'dot',
        className: 'dsh-model-health-dot',
        'data-state': state,
        title,
        'aria-label': title,
        role: 'img',
        onClick: (event) => {
          if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
          if (event && typeof event.preventDefault === 'function') event.preventDefault()
          openPanel(providerId, modelId)
        },
        style: {
          display: 'inline-block',
          width: 7,
          height: 7,
          borderRadius: '50%',
          background: COLORS[state] || COLORS.unknown,
          boxShadow: state === 'ok' ? '0 0 0 2px rgba(52, 211, 153, 0.18)' : 'none',
          marginInlineEnd: 6,
          verticalAlign: 'middle',
          flex: '0 0 auto',
          cursor: 'pointer',
        },
      })

      // The label slot is single-occupant and a contribution replaces the
      // shipped label — name and badge included — so both are rebuilt here.
      const inTrigger = placement === 'trigger'
      const tone = (model.badge && model.badge.tone) || 'neutral'
      const toneColor = TONES[tone] || TONES.neutral

      const label = h(
        'span',
        {
          key: 'name',
          style: {
            display: inTrigger ? 'var(--dsh-composer-model-text-display, inline)' : 'inline',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
            minWidth: 0,
          },
        },
        name,
      )

      const badgeEl = badge
        ? h(
            'span',
            {
              key: 'badge',
              style: {
                marginInlineStart: inTrigger ? 0 : 6,
                marginInlineEnd: inTrigger ? 6 : 0,
                padding: '0 5px',
                borderRadius: 4,
                fontSize: '0.86em',
                lineHeight: 1.45,
                whiteSpace: 'nowrap',
                flex: '0 0 auto',
                color: toneColor,
                background: tint(toneColor, 0.14),
                border: `1px solid ${tint(toneColor, 0.3)}`,
              },
            },
            badge,
          )
        : null

      // Shipped order: badge before the name in the trigger, after it in menus.
      const children = inTrigger ? [dot, badgeEl, label] : [dot, label, badgeEl]

      return h(
        'span',
        {
          style: {
            display: 'inline-flex',
            alignItems: 'center',
            minWidth: 0,
            verticalAlign: 'middle',
          },
        },
        ...children.filter(Boolean),
      )
    }

    function hourLabel(hour) {
      return (hour < 10 ? '0' : '') + hour + ':00'
    }

    function rangeText(bucket) {
      if (!bucket || bucket.avgMs == null) return ''
      return hourLabel(bucket.hour) + ' · ' + shortMs(bucket.avgMs)
    }

    /**
     * Peak/off-peak panel. One bar per local hour of today, height = average
     * probe latency for that hour. Only successful probes are folded in, so a
     * tall bar means slow, not broken — a broken hour simply has no bar.
     */
    function Panel() {
      const route = usePanelRoute()
      const detail = useRouteDetail(route)
      const zh = prefersZh()

      useEffect(() => {
        if (!route) return undefined
        const onKey = (event) => {
          if (event && event.key === 'Escape') closePanel()
        }
        document.addEventListener('keydown', onKey)
        return () => document.removeEventListener('keydown', onKey)
      }, [route])

      if (!route) return null

      const hourly = (detail && Array.isArray(detail.hourly) && detail.hourly) || []
      const samples = (detail && typeof detail.samples === 'number' && detail.samples) || 0
      const recent = (detail && Array.isArray(detail.recent) && detail.recent) || []
      const peak = detail && detail.peak
      const offPeak = detail && detail.offPeak
      const measured = hourly.filter((bucket) => bucket && bucket.n > 0 && bucket.avgMs != null)
      const tallest = measured.reduce((max, bucket) => (bucket.avgMs > max ? bucket.avgMs : max), 0)

      const bars = hourly.length
        ? hourly.map((bucket) => {
            const has = bucket.n > 0 && bucket.avgMs != null
            const ratio = has && tallest ? Math.max(0.06, bucket.avgMs / tallest) : 0
            return h(
              'div',
              {
                key: 'h' + bucket.hour,
                title: has
                  ? (zh ? `${hourLabel(bucket.hour)} · 平均 ${shortMs(bucket.avgMs)} · 最慢 ${shortMs(bucket.maxMs)} · ${bucket.n} 次`
                       : `${hourLabel(bucket.hour)} · avg ${shortMs(bucket.avgMs)} · worst ${shortMs(bucket.maxMs)} · ${bucket.n} probes`)
                  : (zh ? `${hourLabel(bucket.hour)} · 没有样本` : `${hourLabel(bucket.hour)} · no samples`),
                style: {
                  flex: '1 1 0',
                  minWidth: 0,
                  display: 'flex',
                  flexDirection: 'column',
                  justifyContent: 'flex-end',
                  height: '100%',
                },
              },
              h('div', {
                style: {
                  height: has ? ratio * 100 + '%' : 2,
                  borderRadius: '3px 3px 0 0',
                  background: has
                    ? bucket.avgMs <= SLOW_MS
                      ? COLORS.ok
                      : COLORS.slow
                    : 'rgba(148, 163, 184, 0.22)',
                  transition: 'height 160ms ease-out',
                },
              }),
            )
          })
        : [
            h(
              'div',
              { key: 'empty', style: { opacity: 0.6, fontSize: 12 } },
              zh ? '这条路线今天还没有样本 — 圆点每 5 分钟测一次，攒一会儿就有曲线了。'
                 : 'No samples for this route today — the dot probes every 5 minutes, the curve fills in as it goes.',
            ),
          ]

      const spark = recent.length > 1
        ? h(
            'div',
            {
              key: 'spark',
              style: {
                display: 'flex',
                alignItems: 'flex-end',
                gap: 1,
                height: 26,
                marginTop: 10,
                opacity: 0.75,
              },
            },
            ...recent.map((point, index) => {
              const latency = typeof point.latencyMs === 'number' ? point.latencyMs : 0
              const max = recent.reduce((m, p) => Math.max(m, typeof p.latencyMs === 'number' ? p.latencyMs : 0), 1)
              return h('div', {
                key: 'p' + index,
                title: new Date(point.at).toLocaleString() + ' · ' + shortMs(point.latencyMs),
                style: {
                  flex: '1 1 0',
                  minWidth: 1,
                  height: Math.max(2, (latency / max) * 100) + '%',
                  background: point.state === 'slow' ? COLORS.slow : COLORS.ok,
                  borderRadius: 1,
                },
              })
            }),
          )
        : null

      return h(
        'div',
        {
          key: 'model-health-panel',
          style: { position: 'fixed', inset: 0, zIndex: 1170, display: 'flex', alignItems: 'center', justifyContent: 'center' },
          onClick: (event) => {
            if (event && event.target === event.currentTarget) closePanel()
          },
        },
        h('div', { style: { position: 'absolute', inset: 0, background: 'rgba(6, 9, 14, 0.5)', backdropFilter: 'blur(3px)' } }),
        h(
          'div',
          {
            style: {
              position: 'relative',
              width: 'min(560px, 92vw)',
              borderRadius: 14,
              border: '1px solid rgba(148, 163, 184, 0.22)',
              background: 'var(--dsw-alias-bg-layer-3, #12161d)',
              color: 'var(--dsw-alias-label-primary, #e6edf3)',
              padding: '16px 18px 14px',
              boxShadow: '0 24px 60px rgba(0, 0, 0, 0.45)',
              fontFamily: 'inherit',
            },
          },
          h(
            'div',
            { style: { display: 'flex', alignItems: 'baseline', gap: 8, marginBottom: 4 } },
            h('div', { style: { fontSize: 14, fontWeight: 600 } }, String(route.model)),
            h('div', { style: { fontSize: 12, opacity: 0.55 } }, String(route.provider)),
            h('div', { style: { flex: '1 1 auto' } }),
            h('button', {
              type: 'button',
              onClick: closePanel,
              title: zh ? '关闭（Esc）' : 'Close (Esc)',
              style: {
                border: 'none',
                background: 'transparent',
                color: 'inherit',
                opacity: 0.6,
                cursor: 'pointer',
                fontSize: 15,
                lineHeight: 1,
                padding: '2px 4px',
              },
            }, '×'),
          ),
          h(
            'div',
            { style: { fontSize: 12, opacity: 0.6, marginBottom: 12 } },
            zh ? `今天（本地 0–24 点）· 柱高 = 该时段平均探活耗时 · 共 ${samples} 个样本，只算成功的探测`
               : `Today (local 0–24h) · bar height = average probe latency · ${samples} samples, successes only`,
          ),
          h('div', { style: { display: 'flex', alignItems: 'flex-end', gap: 2, height: 116 } }, ...bars),
          h(
            'div',
            { style: { display: 'flex', justifyContent: 'space-between', fontSize: 10, opacity: 0.45, marginTop: 4 } },
            h('span', null, '00'),
            h('span', null, '06'),
            h('span', null, '12'),
            h('span', null, '18'),
            h('span', null, '23'),
          ),
          spark,
          h(
            'div',
            { style: { display: 'flex', gap: 10, marginTop: 12, fontSize: 12 } },
            h(
              'div',
              { style: { flex: 1, padding: '8px 10px', borderRadius: 8, background: 'rgba(52, 211, 153, 0.1)' } },
              h('div', { style: { opacity: 0.55, fontSize: 11 } }, zh ? '最快时段' : 'Quietest hour'),
              h('div', { style: { marginTop: 2 } }, offPeak ? rangeText(offPeak) : (zh ? '样本还不够' : 'Not enough samples')),
            ),
            h(
              'div',
              { style: { flex: 1, padding: '8px 10px', borderRadius: 8, background: 'rgba(245, 158, 11, 0.1)' } },
              h('div', { style: { opacity: 0.55, fontSize: 11 } }, zh ? '最慢时段' : 'Busiest hour'),
              h('div', { style: { marginTop: 2 } }, peak ? rangeText(peak) : (zh ? '样本还不够' : 'Not enough samples')),
            ),
          ),
          h(
            'div',
            { style: { marginTop: 10, fontSize: 11, opacity: 0.45, lineHeight: 1.5 } },
            zh
              ? '探活是一次 maxTokens=1 的最小请求，耗时主要是排队 + 首 token；思考型模型的推理开销会掺进来，所以只和自己比（今天 vs 昨天），不要拿一条路线去横比另一条。'
              : 'A probe is one maxTokens=1 request, so latency is mostly queueing plus first token; thinking models add reasoning overhead on top. Compare a route with itself across the day, not one route against another.',
          ),
          !detail || !samples
            ? h('div', { style: { marginTop: 8, fontSize: 11, opacity: 0.5 } }, zh ? '这条路线还没有探活记录。' : 'No probe record for this route yet.')
            : null,
        ),
      )
    }

    return {
      name: 'dsh-plugin-model-health',
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('conversation.input.model.label', () =>
          ctx.slots.register({ name: 'conversation.input.model.label' }, Dot),
        )
        ctx.slots.inject('shell.overlay', () =>
          ctx.slots.register({ name: 'shell.overlay', id: 'model-health-panel', order: 45 }, Panel),
        )
        const onVisible = () => {
          visible = !(document && document.hidden)
          if (visible) {
            if (mounted.size) watchRoutes([...mounted.values()])
            if (probeRows > 0) startPolling()
          } else {
            stopPolling()
          }
        }
        if (typeof document !== 'undefined') {
          document.addEventListener('visibilitychange', onVisible)
        }
        ctx.effect(() => () => {
          if (typeof document !== 'undefined') {
            document.removeEventListener('visibilitychange', onVisible)
          }
          listeners.clear()
          mounted.clear()
          probeRows = 0
          if (stopTimer !== null) {
            clearTimeout(stopTimer)
            stopTimer = null
          }
          stopPolling()
        })
      },
    }
  },
})
