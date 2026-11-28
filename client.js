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
        mounted.set(key, { provider: providerId, model: modelId })
        enterProbe()
        if (visible) watchRoutes([{ provider: providerId, model: modelId }])
        return () => {
          if (mounted.get(key)) mounted.delete(key)
          leaveProbe()
        }
      }, [providerId, modelId, probing])

      const state = (entry && entry.state) || 'unknown'
      const title = describe(state, entry)
      const name = String(model.name || model.id || '')
      const badge = badgeText(model.badge)

      const dot = h('span', {
        key: 'dot',
        className: 'dsh-model-health-dot',
        'data-state': state,
        title,
        'aria-label': title,
        role: 'img',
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
          cursor: 'default',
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

    return {
      name: 'dsh-plugin-model-health',
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('conversation.input.model.label', () =>
          ctx.slots.register({ name: 'conversation.input.model.label' }, Dot),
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
