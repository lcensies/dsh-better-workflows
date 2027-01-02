/* Conversation definition and disclosure UI adapted from
 * @deepseek-ai/dsh-client-ui-workflow-run 0.3.0-rc.5 (MIT).
 * Copyright (c) 2026 DeepSeek
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */
window.__ModuleLoader__.load({ id: 'dsh-workflows', factory(require) {
  const { createElement: h, useState, useEffect } = require('react')
  const kind = 'workflow-run'
  const tabId = 'dsh-workflows'
  const events = new Set(['run-start', 'phase', 'log', 'agent-start', 'agent-end', 'run-end'].map(type => `tool-workflow/${type}`))
  events.add('plugin:tool-workflow/phase')
  events.add('plugin:tool-workflow/log')
  const abnormal = status => ['failed', 'cancelled', 'interrupted'].includes(status)
  const validRound = n => Number.isSafeInteger(n) && n > 0 ? n : undefined
  const text = s => typeof s === 'string' && s.trim() ? s.trim() : undefined

  // The host gives each definition all matches in session sequence order, including prepends.
  // Every occurrence can anchor a partial run; only run-start establishes ownership.
  const definition = {
    kind, target: 'chat',
    match(event) {
      if (!events.has(event.type) || !text(event.data?.runId)) return null
      return { id: event.data.runId, role: 'start' }
    },
    start: () => null,
    update: () => null,
    buildViewNode({ start, matches, key, id }) {
      if (!start) return null
      const seen = new Set(), stages = [], logs = [], children = new Map(), legacy = new Map()
      let first, last
      for (const match of matches) {
        const { event } = match
        if (seen.has(event.seq)) continue
        seen.add(event.seq)
        const d = event.data, at = d.at ?? event.time
        switch (event.type) {
          case 'tool-workflow/run-start': first ??= match; break
          case 'tool-workflow/run-end': last = { ...d, end: at }; break
          case 'plugin:tool-workflow/phase':
          case 'tool-workflow/phase': stages.push({ ...d, at, order: event.seq }); break
          case 'plugin:tool-workflow/log':
          case 'tool-workflow/log': logs.push(d.message); break
          default: {
            const start = event.type === 'tool-workflow/agent-start'
            if (!text(d.childId)) {
              if (!start) legacy.set(d.seq, { ...d, at })
              break
            }
            const pair = children.get(d.childId) ?? {}
            pair[start ? 'start' : 'end'] ??= { ...d, at, order: event.seq }
            children.set(d.childId, pair)
          }
        }
      }
      const name = text(first?.event.data.name) ?? 'Workflow'
      const attempts = [...children.values()]
      let unmatched = 0
      for (const [seq, end] of legacy) {
        const candidates = attempts.filter(pair => (pair.start ?? pair.end).seq === seq)
        if (candidates.length === 1) candidates[0].end ??= end
        else if (abnormal(end.outcome)) unmatched++
      }
      const members = attempts.map(pair => {
        const d = pair.start ?? pair.end
        const label = (d.labelSource === 'explicit' && text(d.label)) || `${name} child ${d.seq}`
        return { childId: d.childId, seq: d.seq, label, phase: d.phase, round: d.round, order: d.order,
          at: pair.start?.at, end: pair.end?.at, outcome: pair.end?.outcome }
      })
      const data = { ...first?.event.data, ...last, name, members, stages, logs, unmatched,
        bound: !!first, startedAt: first?.event.data.startedAt ?? first?.event.time,
        turn: first?.location.turn, step: first?.location.step?.step }
      return { key, kind, id, target: 'chat', anchorSeq: start.event.seq, location: start.location,
        visibility: 'visible', data }
    },
  }

  function lifecycle(node, sessionId, entries) {
    const run = node.data
    const inherited = entries.some(({ event }) => event.seq > node.anchorSeq && event.type === 'session/end-seed' && event.data.inherited)
      || run.turn?.end?.data.reason.kind === 'forked'
    if (run.stopReason) return { inherited, status: run.stopReason === 'error' ? 'failed' : run.stopReason }
    if (inherited) return { inherited, status: 'interrupted' }
    if (!run.bound) return { status: 'incomplete', unresolved: true }
    const tail = entries.filter(({ event }) => event.seq > node.anchorSeq)
    if (run.jobId) {
      const job = tail.find(({event: e}) => e.type === 'job/settled' && e.data.kind === 'workflow'
        && e.data.owner === sessionId && e.data.jobId === run.jobId)?.event.data
      if (job) return { status: job.producerReported === true
        ? ({ completed: 'completed', failed: 'failed', killed: 'cancelled' })[job.status] : 'incomplete' }
      // Local jobs are drained on owner disposal. A restored session starts a new owner lifecycle.
      if (tail.some(({event}) => event.type === 'session/end-seed')) return { status: 'incomplete' }
    } else {
      const turn = run.turn?.turn
      const reason = run.turn?.end?.data.reason.kind ?? tail.find(({event:e}) => e.type === 'turn/end' && e.data.turn === turn)?.event.data.reason.kind
      const results = new Map()
      for (const { event: e } of tail) {
        if (e.type !== 'tool/result' || !run.callId || turn === undefined || e.data.turn !== turn
          || e.data.step !== run.step || e.data.message.source.callId !== run.callId) continue
        // Pruning replaces the referenced result, not the originating call.
        if (e.surfaceOp?.op === 'replace') results.delete(e.sourceEventSeqs?.[0])
        results.set(e.seq, e.data)
      }
      const result = results.size === 1 && results.values().next().value
      if (result?.message?.isError === false) {
        const calls = entries.filter(({event:e}) => e.type === 'tool/call' && e.seq < node.anchorSeq
          && e.data.turn === turn && e.data.step === run.step && e.data.callId === run.callId)
        if (calls.length === 1 && ['workflow','run_workflow','ralph'].includes(calls[0].event.data.name)) return { status: 'completed' }
      }
      if (reason === 'interrupted') return { status: 'interrupted' }
      if (reason === 'aborted' || result?.error?.name === 'AbortError') return { status: 'cancelled' }
      if (reason || result) return { status: 'incomplete' }
    }
    return { status: 'running' }
  }

  function project(node, sessionId, entries) {
    const data = node.data
    const { status, inherited, unresolved } = lifecycle(node, sessionId, entries)
    const pending = unresolved ? 'unresolved' : ['running','cancelled'].includes(status) ? status : 'interrupted'
    const members = data.members.map(m => ({ ...m, status: m.outcome ?? pending }))
    const groups = new Map()
    function group(title, item) {
      const round = validRound(item.round), key = JSON.stringify([round, title])
      if (!groups.has(key)) groups.set(key, { key, round, title, members: [], order: item.order })
      const g = groups.get(key)
      g.order = Math.min(g.order, item.order)
      if (item.at !== undefined) g.start = Math.min(g.start ?? Infinity, item.at)
      return g
    }
    let current
    for (const stage of data.stages) {
      if (current) current.end = stage.at
      current = group(stage.title, stage)
      current.end = data.end
    }
    for (const m of members) group(m.phase ?? null, m).members.push(m)
    const phases = [...groups.values()].sort((a,b) => a.order - b.order)
    const rounds = new Map(), paths = []
    for (const p of phases) {
      p.active = (p === current && status === 'running') || p.members.some(m => m.status === 'running')
      if (!p.active) p.end = Math.max(p.end ?? 0, ...p.members.map(m => m.end ?? data.end ?? 0)) || undefined
      if (!p.round) { paths.push(p); continue }
      if (!rounds.has(p.round)) {
        const r = { key: `round:${p.round}`, title: `Round ${p.round}`, phases: [], members: [], active: false }
        rounds.set(p.round, r)
        paths.push(r)
      }
      const r = rounds.get(p.round)
      r.phases.push(p)
      r.members.push(...p.members)
      r.active ||= p.active
    }
    const declared = new Set(Array.isArray(data.meta?.phases) ? data.meta.phases.map(p => p?.title).filter(t => typeof t === 'string' && t.length) : [])
    for (const p of phases) declared.delete(p.title)
    const extra = rounds.size ? 0 : declared.size
    const total = phases.length + extra
    const finished = phases.filter(p => !p.active && !p.members.some(m => m.status === 'unresolved')).length + (status === 'running' ? 0 : extra)
    return { ...data, status, inherited, members, paths, total, finished, active: status === 'running' }
  }

  const border = '1px solid var(--dsw-alias-border-l3, #8886)'
  const row = { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8, marginBlock: 6 }
  const box = { border, borderRadius: 10, padding: 10, overflowWrap: 'anywhere', fontSize: 13, lineHeight: 1.6 }
  const field = { display: 'block', boxSizing: 'border-box', width: '100%', color: 'inherit', background: 'transparent', border, borderRadius: 6, padding: 7, marginBottom: 8 }
  const code = { whiteSpace: 'pre-wrap', overflow: 'auto', maxHeight: '35vh', marginBlock: 6 }
  const button = (label, onClick, disabled = false) => h('button', { type: 'button', onClick, disabled,
    style: { color: 'inherit', background: 'var(--dsw-alias-bg-layer-1, transparent)', border, borderRadius: 7,
      padding: '4px 9px', cursor: disabled ? 'default' : 'pointer', opacity: disabled ? 0.55 : 1 } }, label)

  function duration(start, end) {
    if (!Number.isFinite(start) || !Number.isFinite(end)) return ''
    const ms = Math.max(0, end - start)
    const seconds = Math.floor(ms / 1000)
    return ms < 1000 ? `${ms}ms` : seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`
  }

  function summary(group, rows) {
    const settled = group.members.filter(m => !['running','unresolved'].includes(m.status)).length
    const parts = [`${settled}/${group.members.length} agents`]
    for (const status of ['failed','cancelled','interrupted','unresolved']) {
      const count = group.members.filter(m => m.status === status).length
      if (count) parts.push(`${count} ${status}`)
    }
    if (group.unmatched) parts.push(`${group.unmatched} unmatched errors`)
    if (rows && group.members.some(m => m.status !== 'running' && rows.get(m.childId)?.status === 'running')) parts.push('native running')
    return parts.join(' · ')
  }

  function Run({ node, openChild, inspect, rows, visible, renderRow, run, sessionId, useWorkflowEvents }) {
    const entries = useWorkflowEvents?.(window => window.entries) ?? []
    run ??= project(node, sessionId, entries)
    const [now, setNow] = useState(Date.now)
    useEffect(() => {
      if (!run.active || rows) return
      const timer = setInterval(() => setNow(Date.now()), 1000)
      return () => clearInterval(timer)
    }, [run.active, rows])
    const elapsed = (start, item) => duration(start, item.active || item.status === 'running' ? now : item.end)
    const header = [run.status, !rows && elapsed(run.startedAt, run), run.total && `${run.finished}/${run.total} stages`,
      summary(run, rows), !rows && run.jobId && `Job ${run.jobId}`].filter(Boolean).join(' · ')
    function child(m) {
      if (rows) {
        const item = visible.has(m.childId) && rows.get(m.childId)
        return item && h('li', { key: m.childId }, h('ul', { style: listStyle }, renderRow(item)),
          h('small', null, `Workflow: ${m.status}`))
      }
      return h('div', { key: m.childId, style: row },
        run.inherited ? m.label : button(`${m.label} ↗`, () => openChild(m.childId)),
        h('span', null, m.status), h('small', null, elapsed(m.at, m)))
    }
    function path(p) {
      if (rows && !p.active && !p.members.some(m => rows.has(m.childId))) return null
      const title = p.title === null ? 'Unassigned' : p.title || '(empty stage)'
      return h('details', { key: p.key, open: p.active, style: { borderTop: border, paddingBlock: 5, marginInlineStart: 8 } },
        h('summary', { style: { cursor: 'pointer' } }, [title, p.active && 'running', !rows && elapsed(p.start,p), summary(p,rows)].filter(Boolean).join(' · ')),
        p.phases ? p.phases.map(path) : h(rows ? 'ul' : 'div', { style: listStyle }, p.members.map(child)))
    }
    return h('section', { style: box, 'data-run-status': run.status },
      h('div', { style: row }, h('strong', { style: { flex: 1 } }, run.name),
        inspect && button('Inspect', () => inspect(node.id))),
      h('details', { open: run.active },
        h('summary', { style: { cursor: 'pointer' } }, header),
        run.total > 0 && h('progress', { style: { width: '100%' }, 'aria-label': 'Finished stages', value: run.finished, max: run.total }),
        run.paths.map(path),
        !rows && run.logs.length > 0 && h('details', null, h('summary', { style: { cursor: 'pointer' } }, `Log (${run.logs.length})`),
          h('pre', { style: code }, run.logs.join('\n'))),
        !rows && run.error && h('pre', { style: code }, String(run.error)),
        !rows && run.result !== undefined && h('pre', { style: code }, typeof run.result === 'string' ? run.result : JSON.stringify(run.result, null, 2))))
  }

  const listStyle = { listStyle: 'none', margin: 0, padding: 0 }
  function Subagents({ sessionId, items, shown, listClass, renderRow, useWorkflowChat, useWorkflowEvents, useSessions }) {
    const chat = useWorkflowChat(value => value)
    const entries = useWorkflowEvents(window => window.entries)
    const catalog = useSessions(list => list.projectionsBySession[sessionId]?.values.subagentCatalog)
    const direct = new Set(catalog?.filter(e => e.mode !== 'external').map(e => e.id))
    const candidates = new Map(), labels = new Map(), grouped = new Map()
    for (const node of chat?.nodes.values() ?? []) {
      if (node.kind !== kind) continue
      const run = project(node, sessionId, entries)
      if (run.inherited) continue
      for (const m of run.members) {
        if (direct.has(m.childId)) candidates.set(m.childId, candidates.has(m.childId) ? null : { run, node, m })
      }
    }
    for (const item of items) {
      const match = candidates.get(item.id)
      if (!match) continue
      const { run, node, m } = match
      labels.set(item.id, m.label)
      if (!grouped.has(node.id)) grouped.set(node.id, { node, run, rows: new Map() })
    }
    const ordinary = []
    const visible = new Set(shown.map(item => item.id))
    for (const item of items) {
      const match = candidates.get(item.id)
      const row = labels.size && item.withLabels ? item.withLabels(labels) : item
      if (match) grouped.get(match.node.id).rows.set(item.id, row)
      else if (visible.has(item.id)) ordinary.push(renderRow(row))
    }
    return h('ul', { className: listClass }, ...Array.from(grouped.values(), group => h('li', { key: JSON.stringify([sessionId,group.node.id]) },
      h(Run, { ...group, visible, renderRow }))), ...ordinary)
  }

  function object(text, label) {
    let value
    try { value = JSON.parse(text) } catch { throw new Error(`${label}: invalid JSON`) }
    if (!value || Array.isArray(value) || typeof value !== 'object') throw new Error(`${label}: expected a JSON object`)
    return value
  }

  function Catalog({ sessionId, launched }) {
    const blank = { name: '', scope: 'global', meta: '{\n  "description": ""\n}', script: '', args: '{}' }
    const [draft, setDraft] = useState(blank)
    const [saved, setSaved] = useState(null)
    const [list, setList] = useState([])
    const [busy, setBusy] = useState(false)
    const [error, setError] = useState('')
    const { name, scope, script } = draft
    const dirty = ['name', 'scope', 'meta', 'script'].some(k => draft[k] !== (saved ?? blank)[k])
    const canDiscard = () => !dirty || window.confirm('Discard unsaved workflow changes?')
    const edit = key => ({ value: draft[key], onChange: e => setDraft({ ...draft, [key]: e.target.value }) })
    async function request(action, fields = {}, signal) {
      const response = await fetch('/dsh-workflows', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId, action, ...fields }), signal })
      const data = await response.json()
      if (!response.ok || data.error) throw new Error(data.error || `HTTP ${response.status}`)
      return data
    }
    async function perform(task, signal) {
      setError('')
      setBusy(true)
      try { await task() } catch (e) { if (!signal?.aborted) setError(e.message) }
      finally { if (!signal?.aborted) setBusy(false) }
    }
    async function refresh(signal) { setList((await request('list', {}, signal)).workflows) }
    useEffect(() => {
      const controller = new AbortController()
      perform(() => refresh(controller.signal), controller.signal)
      return () => controller.abort()
    }, [sessionId])
    async function load(item) {
      if (!canDiscard()) return
      if (!item) { setDraft(blank); setSaved(null); return }
      const data = await request('read', { name: item.name, scope: item.scope })
      const { name: ignored, ...meta } = data.meta
      const next = { ...blank, name: item.name, scope: data.scope, meta: JSON.stringify(meta, null, 2), script: data.script }
      setDraft(next)
      setSaved(next)
    }
    async function save() {
      object(draft.args, 'Arguments')
      const meta = object(draft.meta, 'Metadata')
      if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(name)) throw new Error('Use a lowercase workflow name with digits or hyphens (1–64 characters).')
      if (typeof meta.description !== 'string' || !meta.description.trim() || !script.trim()) throw new Error('Description and script are required.')
      const overwrite = list.some(item => item.name === name && item.scope === scope)
      if (overwrite && !window.confirm(`Replace ${scope} workflow “${name}”?`)) return
      await request('save', { name, scope, meta, script, overwrite })
      setSaved(draft)
      await refresh()
    }
    async function run() {
      const args = object(draft.args, 'Arguments')
      const result = await request('run', { name, scope, args })
      launched(result.runId)
    }
    const shadowed = scope === 'global' && list.some(item => item.name === name && item.scope === 'repo')
    return h('fieldset', { disabled: busy, style: { border: 0, padding: 0, margin: 0, minWidth: 0 } },
      h('div', { style: row }, button('New workflow', () => perform(() => load())), button('Refresh', () => perform(() => refresh()))),
      h('div', { style: { maxHeight: '25vh', overflow: 'auto' } }, list.map(item =>
        h('div', { key: item.name, style: { marginBottom: 8 } },
          button(`${item.name} · ${item.scope}`, () => perform(() => load(item))), h('div', null, item.description)))),
      h('label', null, 'Name', h('input', { ...edit('name'), style: field, maxLength: 64 })),
      h('label', null, 'Scope', h('select', { ...edit('scope'), style: field },
        h('option', { value: 'global' }, 'Global'), h('option', { value: 'repo' }, 'Repository'))),
      ...[['meta', 'Metadata (JSON)', 4], ['script', 'Script (JavaScript)', 10], ['args', 'Arguments (JSON)', 3]].map(([key, label, rows]) =>
        h('label', { key }, label, h('textarea', { ...edit(key), rows, spellCheck: false, style: { ...field, fontFamily: 'monospace' } }))),
      shadowed && h('p', null, 'A repository workflow shadows this global name.'),
      h('div', { style: row }, button('Save', () => perform(save)), button('Run saved', () => perform(run), !saved || dirty || shadowed),
        h('span', { role: 'status' }, busy ? 'Working…' : dirty ? 'Unsaved changes' : saved ? 'Saved' : '')),
      error && h('p', { role: 'alert' }, error))
  }

  function Panel({ sessionId, useTabInfo, useWorkflowChat, useWorkflowEvents, openChild }) {
    const { tab } = useTabInfo()
    const [selected, select] = useState(tab.navigation.params?.runId)
    useEffect(() => select(tab.navigation.params?.runId), [tab.navigation.revision])
    const chat = useWorkflowChat(value => value)
    const entries = useWorkflowEvents(window => window.entries)
    const runs = chat?.nodes.values().filter(node => node.kind === kind).reverse() ?? []
    const current = runs.find(node => node.id === selected)
    const [visited, setVisited] = useState(!selected)
    return h('div', { style: { ...box, border: 'none', overflow: 'auto' } },
      h('div', { style: row }, button('Catalog', () => { setVisited(true); select(undefined) }),
        button(`Runs (${runs.length})`, () => select(runs[0]?.id), !runs.length)),
      selected && h('label', null, 'Session run', h('select', { style: field, value: selected, onChange: e => select(e.target.value) },
        !current && h('option', { value: selected }, selected),
        runs.map(node => h('option', { key: node.key, value: node.id }, `${node.data.name} · ${lifecycle(node, sessionId, entries).status} · ${node.id}`)))),
      selected && (current ? h(Run, { key: current.key, node: current, openChild, sessionId, useWorkflowEvents }) : h('p', { role: 'status' }, 'Waiting for run events…')),
      (visited || !selected) && h('div', { hidden: !!selected }, h(Catalog, { key: sessionId, sessionId, launched: select })))
  }

  function apply(ctx) {
    ctx.uiConversation.events.register(definition)
    ctx.effect(() => ctx.sidebarRightTabs.register({ id: tabId, kind: tabId, keepMounted: true, title: () => 'Workflows',
      guide: [{ id: 'catalog', order: 65, title: () => 'Workflows', description: () => 'Edit, launch and inspect workflows' }] }), 'workflows: sidebar')
    const openChild = parentSessionId => childSessionId => {
      const address = ctx.sessions.subagentAddress(childSessionId)
      const catalog = ctx.sessions.list.getSnapshot().projectionsBySession[parentSessionId]
      if (address?.parentSessionId !== parentSessionId || address.childSessionId !== childSessionId
        || !['one-shot','continuable'].includes(address.mode) || catalog?.state === 'error'
        || !catalog?.values.subagentCatalog?.some(e => e.id === childSessionId && e.mode === address.mode)) return
      const access = ctx.get('remoteAccess')
      if (['session/events','session/follow'].every(action => access?.source('session',childSessionId,action).getSnapshot() === true)) {
        ctx.uiWorkspace.openSession(address)
      }
    }
    const hooks = id => ({ workflowEvents: ctx.sessions.binding(id).eventSource,
      workflowChat: ctx.uiConversation.binding(id).target('chat') })
    const rows = 'conversation.session.panel.activity.rows'
    ctx.slots.inject(rows, () => ctx.slots.register({ name: rows, key: 'subagents',
      inject: id => ({ hooks: hooks(id) }),
    }, Subagents))
    ctx.slots.inject('conversation.chat.node', () => ctx.slots.register({
      name: 'conversation.chat.node', key: kind, inject: sessionId => ({ hooks: { workflowEvents: ctx.sessions.binding(sessionId).eventSource }, openChild: openChild(sessionId),
        inspect: runId => ctx.sidebarRight.openTabIn(sessionId, tabId, { params: { runId } }) }),
    }, Run))
    ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
      name: 'sidebar.right.pane.tab', key: tabId, inject: sessionId => ({ openChild: openChild(sessionId),
        hooks: hooks(sessionId) }),
    }, Panel))
  }
  return { inject: ['slots', 'uiConversation', 'uiWorkspace', 'sessions', 'sidebarRight', 'sidebarRightTabs'], apply }
} })
