/* SCNS Broker Mesh — dashboard client.
 *
 * Plain DOM + SVG, no framework, no build step, no inline script (strict CSP).
 * The server pushes a full `MetaOverview` over SSE every poll; this file turns
 * it into a topology, KPI tiles, broker cards, a sessions table, a message feed
 * with an operator compose box, and an activity log. All state lives in one
 * object and every tab re-renders from it — simple enough to reason about in
 * a side panel 420px wide.
 */
;(() => {
  'use strict'

  const $ = (sel, root = document) => root.querySelector(sel)
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel))

  const STATE_LABEL = {
    running: 'running',
    starting: 'starting',
    failing: 'failing',
    failed: 'failed',
    'stopped-idle': 'idle · parked',
    'stopped-operator': 'stopped',
    'stop-requested': 'stop requested',
    registered: 'registered',
    unreachable: 'unreachable',
  }
  const STATE_GLYPH = {
    running: '●',
    starting: '◐',
    failing: '▲',
    failed: '✖',
    'stopped-idle': '☾',
    'stopped-operator': '■',
    'stop-requested': '■',
    registered: '○',
    unreachable: '?',
  }
  const SESSION_SEVERITY = {
    active: 'good',
    working: 'good',
    reporting: 'good',
    registered: 'neutral',
    idle: 'warning',
    paused: 'warning',
    completed: 'neutral',
    zombie: 'critical',
    expired: 'serious',
  }
  const HB_SEVERITY = { healthy: 'good', warning: 'warning', stale: 'critical', unknown: 'neutral' }
  const RECENT_MS = 10 * 60 * 1000

  const state = {
    overview: null,
    activity: [],
    tab: 'overview',
    selectedBrokerId: null,
    expanded: new Set(),
    filters: {
      brokerState: '',
      brokerQ: '',
      sessionBroker: '',
      sessionStatus: '',
      sessionQ: '',
      showOperator: false,
      msgBroker: '',
      msgSession: '',
      msgQ: '',
    },
  }

  // ── Helpers ──────────────────────────────────────────────────────────────
  const esc = (v) =>
    String(v ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;')
  const enc = encodeURIComponent

  function agoMs(ms) {
    if (ms === null || ms === undefined || !Number.isFinite(ms)) return '—'
    const s = Math.max(0, Math.round(ms / 1000))
    if (s < 60) return `${s}s ago`
    const m = Math.round(s / 60)
    if (m < 60) return `${m}m ago`
    const h = Math.round(m / 60)
    if (h < 48) return `${h}h ago`
    return `${Math.round(h / 24)}d ago`
  }
  function agoIso(iso) {
    if (!iso) return '—'
    const t = Date.parse(iso)
    return Number.isNaN(t) ? '—' : agoMs(Date.now() - t)
  }
  function fmtDuration(sec) {
    if (sec === null || sec === undefined) return '—'
    const d = Math.floor(sec / 86400)
    const h = Math.floor((sec % 86400) / 3600)
    const m = Math.floor((sec % 3600) / 60)
    if (d > 0) return `${d}d ${h}h`
    if (h > 0) return `${h}h ${m}m`
    if (m > 0) return `${m}m`
    return `${Math.floor(sec)}s`
  }
  const shortId = (id) => (id && id.length > 14 ? `${id.slice(0, 8)}…` : id || '—')
  const brokers = () => (state.overview ? [state.overview.global, ...state.overview.children] : [])
  const brokerOf = (id) => brokers().find((b) => b.id === id) || null
  const brokerLabel = (id) => (brokerOf(id) ? brokerOf(id).label : id)
  const allSessions = () => brokers().flatMap((b) => b.sessions)
  const allMessages = () =>
    brokers()
      .flatMap((b) => b.messages)
      .sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''))
  const sessionById = (brokerId, id) => {
    const b = brokerOf(brokerId)
    return b ? b.sessions.find((s) => s.id === id) || null : null
  }
  function nameOf(brokerId, sessionId) {
    if (!sessionId) return null
    const s = sessionById(brokerId, sessionId)
    if (s && s.isOperator) return 'operator (you)'
    return shortId(sessionId)
  }

  async function api(path, opts = {}) {
    const init = { method: opts.method || 'GET', headers: { Accept: 'application/json' } }
    if (opts.body !== undefined) {
      init.headers['Content-Type'] = 'application/json'
      init.body = JSON.stringify(opts.body)
    }
    const res = await fetch(path, init)
    const text = await res.text()
    let data = null
    try {
      data = text ? JSON.parse(text) : null
    } catch {
      data = { error: text }
    }
    if (!res.ok) {
      const msg = (data && (data.detail || data.error)) || `HTTP ${res.status}`
      const err = new Error(msg)
      err.data = data
      throw err
    }
    return data
  }

  let toastTimer = null
  function toast(message, isError = false) {
    const el = $('#toast')
    el.textContent = message
    el.classList.toggle('err', isError)
    el.hidden = false
    clearTimeout(toastTimer)
    toastTimer = setTimeout(
      () => {
        el.hidden = true
      },
      isError ? 6000 : 3500,
    )
  }

  function badge(severity, label, glyph) {
    return `<span class="badge sev-${esc(severity)}">${glyph ? `<span class="glyph" aria-hidden="true">${esc(glyph)}</span>` : ''}${esc(label)}</span>`
  }
  const stateBadge = (b) => badge(b.severity, STATE_LABEL[b.state] || b.state, STATE_GLYPH[b.state])

  // ── Live connection ──────────────────────────────────────────────────────
  function setLive(mode) {
    const dot = $('#live-dot')
    dot.className = `live-dot is-${mode}`
    const text =
      mode === 'live' ? 'live' : mode === 'down' ? 'disconnected — retrying' : 'connecting'
    dot.title = text
    dot.querySelector('.sr-only').textContent = text
  }

  function mergeActivity(entries) {
    const seen = new Set(state.activity.map((e) => e.id))
    for (const e of entries) if (!seen.has(e.id)) state.activity.push(e)
    state.activity.sort((a, b) => a.id - b.id)
    if (state.activity.length > 500) state.activity.splice(0, state.activity.length - 500)
  }

  function connect() {
    const es = new EventSource('/api/stream')
    es.addEventListener('overview', (e) => {
      state.overview = JSON.parse(e.data)
      setLive('live')
      render()
    })
    es.addEventListener('activity', (e) => {
      mergeActivity(JSON.parse(e.data))
      if (state.tab === 'activity') renderActivity()
      updateCounts()
    })
    es.addEventListener('error', (e) => {
      try {
        const d = JSON.parse(e.data)
        if (d && d.message) toast(d.message, true)
      } catch {
        /* a transport error has no data */
      }
    })
    es.onopen = () => setLive('live')
    es.onerror = () => setLive('down')
  }

  async function loadOnce() {
    try {
      state.overview = await api('/api/overview')
      const act = await api('/api/activity?limit=200')
      mergeActivity((act.entries || []).slice().reverse())
      render()
    } catch (err) {
      setLive('down')
      $('#warnings').hidden = false
      $('#warnings').innerHTML =
        `<strong>Dashboard server unreachable.</strong> ${esc(err.message)}`
    }
  }

  // ── Rendering ────────────────────────────────────────────────────────────
  function render() {
    if (!state.overview) return
    renderHeader()
    renderWarnings()
    updateCounts()
    populateSelects()
    switch (state.tab) {
      case 'overview':
        renderKpis()
        renderTopology()
        renderAttention()
        renderMessageFeed($('#overview-messages'), allMessages().slice(0, 8), { compact: true })
        break
      case 'brokers':
        renderBrokers()
        break
      case 'sessions':
        renderSessions()
        break
      case 'messages':
        renderMessages()
        break
      case 'activity':
        renderActivity()
        break
    }
    if (state.selectedBrokerId && !$('#drawer').hidden) renderDrawer()
  }

  function renderHeader() {
    const o = state.overview
    $('#updated').textContent = `updated ${agoIso(o.generatedAt)} · ${o.collectMs}ms`
  }

  function renderWarnings() {
    const box = $('#warnings')
    const items = state.overview.warnings || []
    if (items.length === 0) {
      box.hidden = true
      return
    }
    box.hidden = false
    box.innerHTML = `<ul>${items.map((w) => `<li>${esc(w)}</li>`).join('')}</ul>`
  }

  function updateCounts() {
    if (!state.overview) return
    const o = state.overview
    const sessions = allSessions().filter((s) => !s.isOperator).length
    const set = (k, v) => {
      const el = $(`[data-count="${k}"]`)
      if (el) el.textContent = v ? String(v) : ''
    }
    set('brokers', o.children.length + 1)
    set('sessions', sessions)
    set('messages', o.totals.messages)
    set('activity', state.activity.length)
  }

  function renderKpis() {
    const o = state.overview
    const g = o.global
    const sup = o.supervisor
    const t = o.totals
    const bs = t.brokersByState
    const attention = bs.failing + bs.failed + bs.unreachable + bs['stop-requested']
    const parked = bs['stopped-idle'] + bs['stopped-operator']
    const byStatus = Object.entries(t.sessionsByStatus)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 3)
      .map(([k, v]) => `${esc(k)} ${v}`)
      .join(' · ')
    $('#kpis').innerHTML = `
      <div class="kpi">
        <span class="kpi-label">Global broker</span>
        <span class="kpi-value">${stateBadge(g)}</span>
        <span class="kpi-sub">${g.health.reachable ? `up ${esc(fmtDuration(g.health.uptimeSeconds))} · :${esc(g.port)} · v${esc(g.health.version || '?')}` : esc(g.health.error || 'not answering')}</span>
      </div>
      <div class="kpi">
        <span class="kpi-label">Meta-broker supervisor</span>
        <span class="kpi-value">${badge(sup.alive ? 'good' : o.children.length ? 'critical' : 'neutral', sup.alive ? 'up' : 'down', sup.alive ? '●' : '✖')}</span>
        <span class="kpi-sub">${sup.alive ? `pid ${esc(sup.pid)} · since ${esc(agoIso(sup.startedAt))}` : sup.registryExists ? 'children are unsupervised' : 'no registry — meta-broker not set up'}</span>
      </div>
      <div class="kpi">
        <span class="kpi-label">Child brokers running</span>
        <span class="kpi-value">${bs.running}<span class="unit">of ${o.children.length} registered</span></span>
        <span class="kpi-sub">${bs.starting ? `<span>starting ${bs.starting}</span>` : ''}<span>parked ${parked}</span>${attention ? `<span>attention ${attention}</span>` : ''}</span>
      </div>
      <div class="kpi">
        <span class="kpi-label">Sessions</span>
        <span class="kpi-value">${t.sessions}</span>
        <span class="kpi-sub">${byStatus || 'none'}</span>
      </div>
      <div class="kpi">
        <span class="kpi-label">Messages</span>
        <span class="kpi-value">${t.recentMessages}<span class="unit">last 10 min</span></span>
        <span class="kpi-sub">${t.messages} in window · ${t.teams} team${t.teams === 1 ? '' : 's'}</span>
      </div>`
  }

  // ── Topology (SVG) ───────────────────────────────────────────────────────
  function renderTopology() {
    const host = $('#topology')
    const o = state.overview
    const W = Math.max(320, host.clientWidth || 640)
    const CARD_W = 172
    const CARD_H = 66
    const GAP_X = 14
    const GAP_Y = 56
    const PAD = 8
    const DOT_STEP = 15
    const MAX_DOTS = 9

    const children = o.children
    const cols = Math.max(1, Math.floor((W - PAD * 2 + GAP_X) / (CARD_W + GAP_X)))
    const rows = Math.ceil(children.length / cols)
    const topY = PAD
    const childTop = topY + CARD_H + 64
    const H = children.length ? childTop + rows * (CARD_H + GAP_Y) - GAP_Y + PAD + 30 : childTop

    const parts = []
    parts.push(
      `<defs><marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" fill="context-stroke"/></marker></defs>`,
    )

    // Global broker (centered) + supervisor chip (left)
    const gx = Math.max(PAD + 150, (W - CARD_W) / 2)
    const gy = topY
    const sup = o.supervisor
    parts.push(cardSvg(o.global, gx, gy, CARD_W, CARD_H, DOT_STEP, MAX_DOTS, `:${o.global.port}`))
    const supW = 132
    const supX = PAD
    parts.push(
      `<g class="node supervisor ${sup.alive ? 'sev-good' : 'sev-critical'}" data-broker="__supervisor" tabindex="0" role="button" aria-label="meta-broker supervisor ${sup.alive ? 'up' : 'down'}">
        <rect class="card" x="${supX}" y="${gy + 8}" width="${supW}" height="${CARD_H - 16}" rx="10"/>
        <rect class="statebar" x="${supX + 8}" y="${gy + 16}" width="4" height="${CARD_H - 32}"/>
        <text x="${supX + 20}" y="${gy + 30}">supervisor</text>
        <text class="sub" x="${supX + 20}" y="${gy + 45}">${sup.alive ? `up · pid ${esc(sup.pid)}` : 'down'}</text>
      </g>`,
    )
    // supervisor → global hairline
    parts.push(
      `<path class="edge${sup.alive ? '' : ' down'}" d="M${supX + supW},${gy + CARD_H / 2} L${gx},${gy + CARD_H / 2}"/>`,
    )

    // Children
    children.forEach((c, i) => {
      const col = i % cols
      const row = Math.floor(i / cols)
      const inRow = Math.min(cols, children.length - row * cols)
      const rowW = inRow * CARD_W + (inRow - 1) * GAP_X
      const x0 = Math.max(PAD, (W - rowW) / 2)
      const x = x0 + col * (CARD_W + GAP_X)
      const y = childTop + row * (CARD_H + GAP_Y)
      parts.push(
        `<path class="edge${c.state === 'running' ? '' : ' down'}" d="M${gx + CARD_W / 2},${gy + CARD_H} C${gx + CARD_W / 2},${gy + CARD_H + 40} ${x + CARD_W / 2},${y - 40} ${x + CARD_W / 2},${y}"/>`,
      )
      parts.push(
        cardSvg(c, x, y, CARD_W, CARD_H, DOT_STEP, MAX_DOTS, c.port ? `:${c.port}` : 'no port'),
      )
    })

    host.innerHTML = `<svg viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" aria-hidden="false">${parts.join('')}</svg>`
    $('#legend').innerHTML = `
      <li><span class="sw" style="background:var(--good)"></span>running</li>
      <li><span class="sw" style="background:var(--warning)"></span>starting / stop requested</li>
      <li><span class="sw" style="background:var(--serious)"></span>failing / unreachable</li>
      <li><span class="sw" style="background:var(--critical)"></span>failed</li>
      <li><span class="sw" style="background:var(--neutral)"></span>parked / registered</li>
      <li><span class="sw" style="background:var(--series-1)"></span>operator session</li>
      <li><span class="ln"></span>message &lt; 10 min</li>
      <li><span class="ln old"></span>older message</li>
      <li><span class="ln bc"></span>broadcast</li>`

    $$('.node[data-broker]', host).forEach((node) => {
      const id = node.getAttribute('data-broker')
      const open = () => {
        if (id === '__supervisor') {
          openSupervisorDrawer()
          return
        }
        selectBroker(id)
      }
      node.addEventListener('click', open)
      node.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          open()
        }
      })
    })
  }

  function cardSvg(b, x, y, w, h, dotStep, maxDots, portLabel) {
    const sessions = b.sessions
    const dots = sessions.slice(0, maxDots)
    const dotY = y + h - 12
    const dotX = (i) => x + 16 + i * dotStep
    const pos = new Map()
    dots.forEach((s, i) => pos.set(s.id, { x: dotX(i), y: dotY }))
    const hubX = x + w - 14
    const hubY = dotY
    const selected = state.selectedBrokerId === b.id ? ' selected' : ''
    const title = b.kind === 'global' ? 'global broker' : b.label
    const sub = `${portLabel} · ${sessions.filter((s) => !s.isOperator).length} session${sessions.filter((s) => !s.isOperator).length === 1 ? '' : 's'}`
    let out = `<g class="node sev-${esc(b.severity)}${selected}" data-broker="${esc(b.id)}" tabindex="0" role="button" aria-label="${esc(title)} ${esc(STATE_LABEL[b.state] || b.state)}">
      <rect class="card" x="${x}" y="${y}" width="${w}" height="${h}" rx="10"/>
      <rect class="statebar" x="${x + 8}" y="${y + 9}" width="4" height="${h - 18}"/>
      <text x="${x + 20}" y="${y + 20}"><title>${esc(b.projectRoot || b.url || '')}</title>${esc(truncate(title, 18))}</text>
      <text class="sub" x="${x + 20}" y="${y + 34}">${esc(STATE_LABEL[b.state] || b.state)}</text>
      <text class="sub mono" x="${x + 20}" y="${y + 46}">${esc(sub)}</text>`
    // message arcs below the card
    const msgs = b.messages.slice(0, 14)
    for (const m of msgs) {
      const from = pos.get(m.senderId)
      if (!from) continue
      const to = m.receiverId ? pos.get(m.receiverId) : { x: hubX, y: hubY }
      if (!to) continue
      const recent = m.ageMs !== null && m.ageMs < RECENT_MS
      const dx = to.x - from.x
      const depth = 14 + Math.min(26, Math.abs(dx) / 4)
      const cx = (from.x + to.x) / 2
      const cy = dotY + depth
      out += `<path class="msg${recent ? ' recent' : ''}${m.receiverId ? '' : ' broadcast'}" d="M${from.x},${from.y + 4} Q${cx},${cy} ${to.x},${to.y + 4}" marker-end="url(#arrow)"><title>${esc(nameOf(b.id, m.senderId))} → ${esc(m.receiverId ? nameOf(b.id, m.receiverId) : 'everyone')} · ${esc(agoMs(m.ageMs))}</title></path>`
    }
    if (b.messages.some((m) => !m.receiverId)) {
      out += `<circle class="hub" cx="${hubX}" cy="${hubY}" r="4"><title>broadcast</title></circle>`
    }
    dots.forEach((s, i) => {
      out += `<circle class="session hb-${esc(s.heartbeatHealth)}${s.isOperator ? ' operator' : ''}" cx="${dotX(i)}" cy="${dotY}" r="5"><title>${esc(s.isOperator ? 'operator console (you)' : s.id)} · ${esc(s.status)} · heartbeat ${esc(agoMs(s.heartbeatAgeMs))}</title></circle>`
    })
    if (sessions.length > maxDots) {
      out += `<text class="sub" x="${dotX(maxDots) - 2}" y="${dotY + 4}">+${sessions.length - maxDots}</text>`
    }
    out += '</g>'
    return out
  }
  const truncate = (s, n) => (s && s.length > n ? `${s.slice(0, n - 1)}…` : s || '')

  // ── Attention list ───────────────────────────────────────────────────────
  function renderAttention() {
    const items = []
    for (const b of brokers()) {
      if (b.severity === 'good' || b.severity === 'neutral') continue
      items.push({
        severity: b.severity,
        text: `${b.label}: ${STATE_LABEL[b.state] || b.state}${b.notes[0] ? ` — ${b.notes[0]}` : ''}`,
        brokerId: b.id,
      })
    }
    const stale = allSessions().filter(
      (s) =>
        !s.isOperator &&
        s.heartbeatHealth === 'stale' &&
        (s.status === 'active' || s.status === 'working'),
    )
    if (stale.length) {
      items.push({
        severity: 'warning',
        text: `${stale.length} active session${stale.length === 1 ? '' : 's'} with a stale heartbeat`,
        brokerId: null,
        goto: 'sessions',
      })
    }
    const el = $('#attention')
    if (items.length === 0) {
      el.innerHTML = `<li class="empty">Everything registered is either running or deliberately parked.</li>`
      return
    }
    el.innerHTML = items
      .map(
        (it) =>
          `<li>${badge(it.severity, it.severity === 'critical' ? 'critical' : it.severity === 'serious' ? 'attention' : 'watch', it.severity === 'critical' ? '✖' : '▲')}<span class="what">${esc(it.text)}</span>${it.brokerId ? `<button type="button" class="link-btn" data-select="${esc(it.brokerId)}">inspect</button>` : it.goto ? `<button type="button" class="link-btn" data-goto="${esc(it.goto)}">view</button>` : ''}</li>`,
      )
      .join('')
  }

  // ── Brokers tab ──────────────────────────────────────────────────────────
  function brokerActions(b) {
    if (b.kind === 'global') {
      return `<a class="btn btn-sm" href="${esc(b.url)}/health" target="_blank" rel="noopener">health ↗</a>`
    }
    const acts = []
    const st = b.state
    if (st === 'stopped-idle') acts.push(['wake', 'Wake', 'btn'])
    if (st === 'failed' || st === 'stopped-operator') acts.push(['reset', 'Reset & respawn', 'btn'])
    if (
      st === 'running' ||
      st === 'starting' ||
      st === 'failing' ||
      st === 'unreachable' ||
      st === 'registered' ||
      st === 'failed'
    )
      acts.push(['stop', 'Stop', 'btn'])
    if (st === 'stopped-idle') acts.push(['stop', 'Pin down', 'btn'])
    if (
      st === 'failed' ||
      st === 'stopped-operator' ||
      st === 'registered' ||
      st === 'stopped-idle'
    )
      acts.push(['remove', 'Remove', 'btn btn-danger'])
    let html = acts
      .map(
        ([verb, label, cls]) =>
          `<button type="button" class="${cls} btn-sm" data-action="${verb}" data-broker="${esc(b.id)}">${label}</button>`,
      )
      .join('')
    if (b.url && b.health.reachable)
      html += `<a class="btn btn-sm" href="${esc(b.url)}/health" target="_blank" rel="noopener">health ↗</a>`
    if (b.sessions.some((s) => !s.isOperator))
      html += `<button type="button" class="btn btn-sm" data-compose="${esc(b.id)}">Message…</button>`
    return html
  }

  function brokerCard(b) {
    const r = b.registry
    const h = b.health
    const sessions = b.sessions.filter((s) => !s.isOperator)
    const meta = [
      [
        'port',
        b.port
          ? `${b.port}${r && r.desiredPort && r.desiredPort !== b.port ? ` (wants ${r.desiredPort})` : ''}`
          : '—',
      ],
      ['pid', h.pid ?? (r && r.childPid) ?? '—'],
      ['uptime', h.reachable ? fmtDuration(h.uptimeSeconds) : '—'],
      ['memory', h.memoryMb != null ? `${Math.round(h.memoryMb)} MB` : '—'],
      ['idle for', h.lastRequestAgeSeconds != null ? fmtDuration(h.lastRequestAgeSeconds) : '—'],
      ['last seen', r ? agoIso(r.lastSeenAt) : '—'],
      ['teams', b.teams.length],
    ]
    if (r && r.lastResolvedAt) meta.push(['last resolved', agoIso(r.lastResolvedAt)])
    const notes = b.notes
      .map(
        (n) =>
          `<li class="${/mismatch|not answering|requested|error|failure/i.test(n) ? 'warn' : ''}">${esc(n)}</li>`,
      )
      .join('')
    return `<article class="card sev-${esc(b.severity)}${state.selectedBrokerId === b.id ? ' selected' : ''}" data-broker-card="${esc(b.id)}">
      <div class="card-head"><h3 class="ellipsis" title="${esc(b.projectRoot || b.url || '')}">${esc(b.kind === 'global' ? 'global broker' : b.label)}</h3>${stateBadge(b)}</div>
      ${b.projectRoot ? `<div class="mono muted ellipsis" title="${esc(b.projectRoot)}">${esc(b.projectRoot)}</div>` : `<div class="mono muted">${esc(b.url || '')}</div>`}
      <dl class="card-meta">${meta.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join('')}</dl>
      <div class="sessions-strip">${
        sessions.length
          ? sessions
              .slice(0, 8)
              .map(
                (s) =>
                  `<span class="chip" title="${esc(s.id)} · ${esc(s.status)} · heartbeat ${esc(agoMs(s.heartbeatAgeMs))}" data-session="${esc(s.id)}" data-broker="${esc(b.id)}">${esc(shortId(s.id))} · ${esc(s.status)}</span>`,
              )
              .join('') +
            (sessions.length > 8 ? `<span class="chip">+${sessions.length - 8}</span>` : '')
          : '<span class="muted small">no sessions</span>'
      }</div>
      ${notes ? `<ul class="card-notes">${notes}</ul>` : ''}
      <div class="card-actions">${brokerActions(b)}</div>
    </article>`
  }

  function renderBrokers() {
    const q = state.filters.brokerQ.toLowerCase()
    const st = state.filters.brokerState
    const list = brokers().filter((b) => {
      if (st && b.state !== st) return false
      if (!q) return true
      return [b.id, b.label, b.projectRoot, b.port, b.url].some((v) =>
        String(v ?? '')
          .toLowerCase()
          .includes(q),
      )
    })
    const el = $('#brokers')
    el.innerHTML = list.length
      ? list.map(brokerCard).join('')
      : '<p class="empty">No brokers match.</p>'
  }

  // ── Sessions tab ─────────────────────────────────────────────────────────
  function renderSessions() {
    const f = state.filters
    const q = f.sessionQ.toLowerCase()
    const rows = allSessions().filter((s) => {
      if (!f.showOperator && s.isOperator) return false
      if (f.sessionBroker && s.brokerId !== f.sessionBroker) return false
      if (f.sessionStatus && s.status !== f.sessionStatus) return false
      if (
        q &&
        ![s.id, s.purpose, s.workingDir, s.brokerId].some((v) =>
          String(v ?? '')
            .toLowerCase()
            .includes(q),
        )
      )
        return false
      return true
    })
    rows.sort((a, b) => (a.heartbeatAgeMs ?? Infinity) - (b.heartbeatAgeMs ?? Infinity))
    const body = $('#sessions-body')
    if (rows.length === 0) {
      body.innerHTML = `<tr><td colspan="8" class="empty">No sessions match.</td></tr>`
      return
    }
    body.innerHTML = rows
      .map(
        (s) => `<tr>
        <td class="mono"><span class="ellipsis" title="${esc(s.id)}">${s.isOperator ? '<span class="chip me">you</span> ' : ''}${esc(s.id)}</span></td>
        <td><button type="button" class="link-btn" data-select="${esc(s.brokerId)}">${esc(brokerLabel(s.brokerId))}</button></td>
        <td>${badge(SESSION_SEVERITY[s.status] || 'neutral', s.status)}</td>
        <td><span class="ellipsis" title="${esc(s.purpose)}">${esc(s.purpose || '—')}</span></td>
        <td class="mono"><span class="ellipsis" title="${esc(s.workingDir || '')}">${esc(s.workingDir || '—')}</span></td>
        <td>${badge(HB_SEVERITY[s.heartbeatHealth], agoMs(s.heartbeatAgeMs))}</td>
        <td>${s.team ? `${esc(s.team.name)} <span class="muted">(${esc(s.team.role)})</span>` : '—'}</td>
        <td>${s.isOperator ? '' : `<button type="button" class="btn btn-sm" data-compose="${esc(s.brokerId)}" data-to="${esc(s.id)}">Message</button>`}</td>
      </tr>`,
      )
      .join('')
  }

  // ── Messages tab ─────────────────────────────────────────────────────────
  function renderMessageFeed(el, messages, opts = {}) {
    if (messages.length === 0) {
      el.innerHTML = `<li class="empty">No messages in the window. Send one from the Messages tab to see it flow.</li>`
      return
    }
    el.innerHTML = messages
      .map((m) => {
        const recent = m.ageMs !== null && m.ageMs < RECENT_MS
        const from = nameOf(m.brokerId, m.senderId) || '?'
        const fromMe = from === 'operator (you)'
        const to = m.receiverId
          ? nameOf(m.brokerId, m.receiverId) || shortId(m.receiverId)
          : m.teamId
            ? `team ${shortId(m.teamId)}${m.toRole ? ` · ${m.toRole}` : ''}`
            : 'everyone'
        const expanded = state.expanded.has(m.id)
        const ladder = opts.compact
          ? ''
          : `<div class="ladder">
              <span class="chip on">sent</span>
              <span class="chip${m.deliveredAt ? ' on' : ''}" title="${esc(m.deliveredAt || 'not yet delivered')}">delivered</span>
              <span class="chip${m.readAt ? ' on' : ''}" title="${esc(m.readAt || 'not yet read')}">read</span>
              ${m.disposition ? `<span class="chip on">${esc(m.disposition)}</span>` : m.receiverId ? '<span class="chip">no verdict</span>' : ''}
            </div>`
        return `<li class="${recent ? 'recent' : ''}" data-msg="${esc(m.id)}">
          <div class="meta">
            <button type="button" class="chip" data-select="${esc(m.brokerId)}" title="broker">${esc(brokerLabel(m.brokerId))}</button>
            <span class="chip${fromMe ? ' me' : ''}" title="${esc(m.senderId || '')}">${esc(from)}</span>
            <span class="arrow" aria-hidden="true">→</span>
            <span class="chip" title="${esc(m.receiverId || m.teamId || 'broadcast')}">${esc(to)}</span>
            <span class="when" title="${esc(m.createdAt || '')}">${esc(agoMs(m.ageMs))}</span>
          </div>
          <div class="body${expanded || opts.compact ? '' : ' clamp'}" data-toggle="${esc(m.id)}">${esc(m.content)}</div>
          ${ladder}
        </li>`
      })
      .join('')
  }

  function renderMessages() {
    const f = state.filters
    const q = f.msgQ.toLowerCase()
    const list = allMessages().filter((m) => {
      if (f.msgBroker && m.brokerId !== f.msgBroker) return false
      if (f.msgSession && m.senderId !== f.msgSession && m.receiverId !== f.msgSession) return false
      if (
        q &&
        ![m.content, m.senderId, m.receiverId, m.teamId].some((v) =>
          String(v ?? '')
            .toLowerCase()
            .includes(q),
        )
      )
        return false
      return true
    })
    renderMessageFeed($('#messages'), list.slice(0, 300))
    populateRecipients()
  }

  function populateSelects() {
    const bs = brokers()
    const fill = (sel, items, keepValue, firstLabel) => {
      const el = $(sel)
      const current = keepValue ? el.value : ''
      el.innerHTML =
        (firstLabel !== undefined ? `<option value="">${esc(firstLabel)}</option>` : '') +
        items.map(([v, l]) => `<option value="${esc(v)}">${esc(l)}</option>`).join('')
      if (keepValue && items.some(([v]) => v === current)) el.value = current
    }
    const brokerItems = bs.map((b) => [b.id, b.kind === 'global' ? 'global broker' : b.label])
    fill('#f-session-broker', brokerItems, true, 'all')
    fill('#f-msg-broker', brokerItems, true, 'all')
    const statuses = [...new Set(allSessions().map((s) => s.status))].sort().map((s) => [s, s])
    fill('#f-session-status', statuses, true, 'all')
    const msgSessions = [
      ...new Set(
        allMessages()
          .flatMap((m) => [m.senderId, m.receiverId])
          .filter(Boolean),
      ),
    ].map((id) => [id, shortId(id)])
    fill('#f-msg-session', msgSessions, true, 'any')
    const live = bs
      .filter((b) => b.url && b.health.reachable)
      .map((b) => [b.id, b.kind === 'global' ? 'global broker' : b.label])
    const cb = $('#c-broker')
    const prev = cb.value
    cb.innerHTML = live.map(([v, l]) => `<option value="${esc(v)}">${esc(l)}</option>`).join('')
    if (live.some(([v]) => v === prev)) cb.value = prev
    populateRecipients()
  }

  function populateRecipients(preselect) {
    const cb = $('#c-broker')
    const b = brokerOf(cb.value)
    const sel = $('#c-recipient')
    const prev = preselect || sel.value
    const items = b
      ? [
          ...b.sessions
            .filter((s) => !s.isOperator)
            .map((s) => [
              `s:${s.id}`,
              `${shortId(s.id)} · ${s.status}${s.purpose ? ` · ${truncate(s.purpose, 28)}` : ''}`,
            ]),
          ...b.teams.map((t) => [`t:${t.id}`, `team: ${t.name}`]),
        ]
      : []
    sel.innerHTML =
      `<option value="">everyone on ${esc(b ? (b.kind === 'global' ? 'global broker' : b.label) : 'broker')} (broadcast)</option>` +
      items.map(([v, l]) => `<option value="${esc(v)}">${esc(l)}</option>`).join('')
    if (items.some(([v]) => v === prev)) sel.value = prev
  }

  // ── Activity tab ─────────────────────────────────────────────────────────
  function renderActivity() {
    const el = $('#activity')
    const list = state.activity.slice().reverse()
    if (list.length === 0) {
      el.innerHTML = `<li class="empty">Nothing has changed since the dashboard started. Changes to brokers, sessions and messages appear here.</li>`
      return
    }
    el.innerHTML = list
      .slice(0, 300)
      .map(
        (e) =>
          `<li><span class="dot sev-${esc(e.severity)}" aria-hidden="true"></span><span class="text">${e.brokerId ? `<button type="button" class="link-btn" data-select="${esc(e.brokerId)}">${esc(brokerLabel(e.brokerId))}</button> · ` : ''}${esc(e.text)}</span><span class="when" title="${esc(e.at)}">${esc(agoIso(e.at))}</span></li>`,
      )
      .join('')
  }

  // ── Drawer ───────────────────────────────────────────────────────────────
  function selectBroker(id) {
    state.selectedBrokerId = id
    $('#drawer').hidden = false
    renderDrawer()
    if (state.tab === 'overview') renderTopology()
    if (state.tab === 'brokers') renderBrokers()
  }
  function closeDrawer() {
    $('#drawer').hidden = true
    state.selectedBrokerId = null
    if (state.tab === 'overview') renderTopology()
    if (state.tab === 'brokers') renderBrokers()
  }
  function kv(pairs) {
    return `<dl class="kv">${pairs.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${v === '' || v === null || v === undefined ? '—' : esc(v)}</dd>`).join('')}</dl>`
  }
  function renderDrawer() {
    const b = brokerOf(state.selectedBrokerId)
    if (!b) return
    $('#drawer-title').textContent = b.kind === 'global' ? 'global broker' : b.label
    const r = b.registry
    const h = b.health
    const sessions = b.sessions
    $('#drawer-body').innerHTML = `
      <div>${stateBadge(b)}</div>
      ${b.notes.length ? `<ul class="card-notes">${b.notes.map((n) => `<li>${esc(n)}</li>`).join('')}</ul>` : ''}
      <h3>Live</h3>
      ${kv([
        ['url', b.url],
        ['reachable', h.reachable ? 'yes' : `no — ${h.error || ''}`],
        ['health', h.status],
        ['version', h.version],
        ['uptime', h.reachable ? fmtDuration(h.uptimeSeconds) : null],
        ['memory', h.memoryMb != null ? `${Math.round(h.memoryMb)} MB` : null],
        ['pid', h.pid],
        ['instance', h.instanceId],
        ['idle for', h.lastRequestAgeSeconds != null ? fmtDuration(h.lastRequestAgeSeconds) : null],
        ['teams', b.teams.length],
        [
          'tasks',
          h.pendingTasks != null
            ? `${h.pendingTasks} pending · ${h.inProgressTasks} in progress`
            : null,
        ],
      ])}
      ${
        r
          ? `<h3>Registry</h3>${kv([
              ['project id', r.projectId],
              ['root', r.projectRoot],
              ['status', `${r.status}${r.stoppedReason ? ` (${r.stoppedReason})` : ''}`],
              ['desired port', r.desiredPort],
              ['bound port', r.boundPort],
              ['child pid', r.childPid],
              ['instance', r.instanceId],
              ['health failures', r.healthFailures],
              ['last error', r.lastError],
              ['last seen', r.lastSeenAt ? `${agoIso(r.lastSeenAt)} (${r.lastSeenAt})` : null],
              ['last resolved', r.lastResolvedAt ? agoIso(r.lastResolvedAt) : 'never'],
              ['autonomy', r.autonomyLevel],
              ['write target', r.writeTargetRepo ?? r.selfIssueRepo],
              ['upstream repo', r.upstreamRepo],
              ['registered', r.createdAt],
            ])}`
          : ''
      }
      <h3>Sessions (${sessions.length})</h3>
      ${sessions.length ? `<ul class="plain-list">${sessions.map((s) => `<li><span class="what mono" title="${esc(s.id)}">${s.isOperator ? '<span class="chip me">you</span> ' : ''}${esc(shortId(s.id))} <span class="muted">${esc(s.purpose || '')}</span></span>${badge(SESSION_SEVERITY[s.status] || 'neutral', s.status)}${s.isOperator ? '' : `<button type="button" class="link-btn" data-compose="${esc(b.id)}" data-to="${esc(s.id)}">message</button>`}</li>`).join('')}</ul>` : '<p class="muted small">none</p>'}
      <div class="card-actions">${brokerActions(b)}</div>`
  }
  function openSupervisorDrawer() {
    const s = state.overview.supervisor
    state.selectedBrokerId = null
    $('#drawer').hidden = false
    $('#drawer-title').textContent = 'meta-broker supervisor'
    $('#drawer-body').innerHTML = `
      <div>${badge(s.alive ? 'good' : 'critical', s.alive ? 'up' : 'down', s.alive ? '●' : '✖')}</div>
      ${kv([
        ['pid', s.pid],
        ['started', s.startedAt ? `${agoIso(s.startedAt)} (${s.startedAt})` : null],
        ['pidfile', s.pidfilePath],
        ['registry', `${s.registryPath}${s.registryExists ? '' : ' (missing)'}`],
      ])}
      <p class="muted small">The supervisor has no HTTP listener: it is supervised by the watchdog via its pidfile. Every action on this dashboard is a registry write the supervisor executes on its next tick (every 5s by default).</p>`
  }

  // ── Actions ──────────────────────────────────────────────────────────────
  function confirmDialog(title, text, okLabel = 'Confirm', danger = true) {
    return new Promise((resolve) => {
      const dlg = $('#dlg-confirm')
      $('#confirm-title').textContent = title
      $('#confirm-text').textContent = text
      const ok = $('#confirm-ok')
      ok.textContent = okLabel
      ok.className = `btn ${danger ? 'btn-danger' : 'btn-primary'}`
      const onClose = () => {
        dlg.removeEventListener('close', onClose)
        resolve(dlg.returnValue === 'ok')
      }
      dlg.addEventListener('close', onClose)
      dlg.returnValue = ''
      ok.value = 'ok'
      dlg.showModal()
    })
  }

  const CONFIRM = {
    stop: (b) => [
      `Stop ${b.label}?`,
      `The registry row flips to stopped/operator and the supervisor stops the child broker on its next tick. Sessions in ${b.projectRoot || 'this project'} will fall back to the global broker until you reset it.`,
      'Stop',
    ],
    remove: (b) => [
      `Remove ${b.label} from the registry?`,
      `${b.projectRoot || b.id} will no longer get a child broker. Its per-project database is left on disk.`,
      'Remove',
    ],
    reset: (b) => [
      `Reset ${b.label}?`,
      `Clears the ${STATE_LABEL[b.state] || b.state} state so the supervisor respawns the child broker on its next tick.`,
      'Reset',
      false,
    ],
  }

  async function runBrokerAction(brokerId, verb) {
    const b = brokerOf(brokerId)
    if (!b) return
    if (CONFIRM[verb]) {
      const [title, text, okLabel, danger] = CONFIRM[verb](b)
      if (!(await confirmDialog(title, text, okLabel, danger))) return
    }
    try {
      const res = await api(`/api/brokers/${enc(brokerId)}/${verb}`, { method: 'POST', body: {} })
      toast(res.detail || 'done', !res.ok)
    } catch (err) {
      toast(err.message, true)
    }
  }

  function openCompose(brokerId, sessionId) {
    switchTab('messages')
    const cb = $('#c-broker')
    if (brokerId && Array.from(cb.options).some((o) => o.value === brokerId)) cb.value = brokerId
    populateRecipients(sessionId ? `s:${sessionId}` : undefined)
    $('#c-content').focus()
  }

  async function submitCompose(e) {
    e.preventDefault()
    const brokerId = $('#c-broker').value
    const recipient = $('#c-recipient').value
    const content = $('#c-content').value.trim()
    if (!brokerId) return toast('Pick a running broker first.', true)
    if (!content) return
    const body = { content }
    if (recipient.startsWith('s:')) body.receiverId = recipient.slice(2)
    if (recipient.startsWith('t:')) body.teamId = recipient.slice(2)
    const btn = $('#compose button[type="submit"]')
    btn.disabled = true
    try {
      await api(`/api/brokers/${enc(brokerId)}/messages`, { method: 'POST', body })
      $('#c-content').value = ''
      toast(
        `Sent to ${recipient ? (recipient.startsWith('t:') ? 'team' : shortId(recipient.slice(2))) : 'everyone'} on ${brokerLabel(brokerId)}.`,
      )
    } catch (err) {
      toast(err.message, true)
    } finally {
      btn.disabled = false
    }
  }

  async function submitRegister(e) {
    e.preventDefault()
    const path = $('#r-path').value.trim()
    const port = $('#r-port').value ? Number($('#r-port').value) : null
    const autonomyLevel = $('#r-autonomy').value ? Number($('#r-autonomy').value) : null
    if (!path) return
    try {
      const res = await api('/api/projects', {
        method: 'POST',
        body: { path, port, autonomyLevel },
      })
      toast(res.detail || 'registered', !res.ok)
      if (res.ok) {
        $('#dlg-register').close()
        $('#register-form').reset()
      }
    } catch (err) {
      toast(err.message, true)
    }
  }

  // ── Tabs & wiring ────────────────────────────────────────────────────────
  function switchTab(tab) {
    state.tab = tab
    $$('.tab-btn').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.tab === tab)))
    $$('.tab').forEach((p) => {
      p.hidden = p.id !== `tab-${tab}`
    })
    if (location.hash !== `#${tab}`) history.replaceState(null, '', `#${tab}`)
    render()
  }

  function wire() {
    $$('.tab-btn').forEach((b) => b.addEventListener('click', () => switchTab(b.dataset.tab)))
    $('#btn-refresh').addEventListener('click', async () => {
      try {
        state.overview = await api('/api/refresh', { method: 'POST', body: {} })
        render()
        toast('Refreshed.')
      } catch (err) {
        toast(err.message, true)
      }
    })
    $('#btn-register').addEventListener('click', () => $('#dlg-register').showModal())
    $('#register-form').addEventListener('submit', submitRegister)
    $$('[data-close]').forEach((b) =>
      b.addEventListener('click', () => b.closest('dialog').close()),
    )
    $('#drawer-close').addEventListener('click', closeDrawer)
    $('#compose').addEventListener('submit', submitCompose)
    $('#c-broker').addEventListener('change', () => populateRecipients())

    const bind = (sel, key, evt = 'input') =>
      $(sel).addEventListener(evt, (e) => {
        state.filters[key] = e.target.type === 'checkbox' ? e.target.checked : e.target.value
        render()
      })
    bind('#f-broker-state', 'brokerState', 'change')
    bind('#f-broker-q', 'brokerQ')
    bind('#f-session-broker', 'sessionBroker', 'change')
    bind('#f-session-status', 'sessionStatus', 'change')
    bind('#f-session-q', 'sessionQ')
    bind('#f-show-operator', 'showOperator', 'change')
    bind('#f-msg-broker', 'msgBroker', 'change')
    bind('#f-msg-session', 'msgSession', 'change')
    bind('#f-msg-q', 'msgQ')

    // Delegated clicks: select broker, goto tab, actions, compose, expand message
    document.addEventListener('click', (e) => {
      const t = e.target.closest(
        '[data-select],[data-goto],[data-action],[data-compose],[data-toggle],[data-session]',
      )
      if (!t) return
      if (t.dataset.action) return runBrokerAction(t.dataset.broker, t.dataset.action)
      if (t.dataset.compose) return openCompose(t.dataset.compose, t.dataset.to || null)
      if (t.dataset.goto) return switchTab(t.dataset.goto)
      if (t.dataset.toggle) {
        if (state.expanded.has(t.dataset.toggle)) state.expanded.delete(t.dataset.toggle)
        else state.expanded.add(t.dataset.toggle)
        t.classList.toggle('clamp')
        return
      }
      if (t.dataset.session) {
        state.filters.sessionQ = t.dataset.session
        $('#f-session-q').value = t.dataset.session
        switchTab('sessions')
        return
      }
      if (t.dataset.select) selectBroker(t.dataset.select)
    })

    let resizeTimer = null
    window.addEventListener('resize', () => {
      clearTimeout(resizeTimer)
      resizeTimer = setTimeout(() => {
        if (state.tab === 'overview' && state.overview) renderTopology()
      }, 120)
    })

    // "x ago" labels drift between pushes; nudge them along.
    setInterval(() => {
      if (state.overview && document.visibilityState === 'visible') renderHeader()
    }, 5000)

    const initial = location.hash.replace('#', '')
    if (['overview', 'brokers', 'sessions', 'messages', 'activity'].includes(initial))
      state.tab = initial
    switchTab(state.tab)
  }

  wire()
  loadOnce()
  connect()
})()
