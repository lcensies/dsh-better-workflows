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
  const events = new Set(['phase', 'log', 'agent-start', 'agent-end', 'run-end'].map(type => `tool-workflow/${type}`))
  const abnormal = status => ['failed', 'cancelled', 'interrupted'].includes(status)

  function project(state, location) {
    const reason = location.turn?.end?.data.reason.kind
    const interrupted = reason === 'interrupted' || reason === 'forked'
    const status = state.stopReason === 'error' ? 'failed' : state.stopReason ?? (interrupted ? 'interrupted' : 'running')
    const phases = new Map()
    function group(title) {
      if (!phases.has(title)) phases.set(title, { title, members: [] })
      return phases.get(title)
    }
    if (Array.isArray(state.meta?.phases)) {
      for (const phase of state.meta.phases) if (typeof phase?.title === 'string') group(phase.title)
    }
    let active
    for (const { title, at } of state.stages) {
      if (active && active.title !== title) active.end = at
      active = group(title)
      active.start ??= at
    }
    if (active) active.end = state.end
    for (const member of state.members) {
      const phase = group(member.phase ?? null)
      phase.start = Math.min(phase.start ?? Infinity, member.at)
      phase.members.push({ ...member, status: member.outcome ?? (status === 'completed' ? 'interrupted' : status) })
    }
    for (const phase of phases.values()) {
      const { members, start } = phase
      const running = members.some(m => m.status === 'running') || (phase === active && status === 'running')
      phase.status = start === undefined ? (status === 'running' ? 'pending' : 'skipped') : running ? 'running'
        : members.find(m => abnormal(m.status))?.status ?? (phase === active ? status : 'completed')
      if (!running && start !== undefined) {
        phase.end = Math.max(start, phase.end ?? start, ...members.map(m => m.end ?? state.end ?? start))
      }
    }
    return { ...state, status, phases: [...phases.values()] }
  }

  const definition = {
    kind, target: 'chat',
    match(event) {
      const start = event.type === 'tool-workflow/run-start'
      if (!start && !events.has(event.type)) return null
      return { id: String(event.data.runId), role: start ? 'start' : 'update' }
    },
    start(_, { event }) {
      return { ...event.data, startedAt: event.data.startedAt ?? event.time, members: [], stages: [], logs: [] }
    },
    update({ state }, { event: { type, data, time } }) {
      const at = data.at ?? time
      switch (type) {
        case 'tool-workflow/phase': return { ...state, stages: [...state.stages, data] }
        case 'tool-workflow/log': return { ...state, logs: [...state.logs, data.message] }
        case 'tool-workflow/agent-start': return { ...state, members: [...state.members, { ...data, at }] }
        case 'tool-workflow/agent-end':
          return { ...state, members: state.members.map(m => m.seq === data.seq
            ? { ...m, outcome: data.outcome, end: at } : m) }
        case 'tool-workflow/run-end': return { ...state, ...data, end: at }
        default: return state
      }
    },
    buildViewNode({ start, state, key, id }) {
      if (!start) return null
      return { key, kind, id, target: 'chat', anchorSeq: start.event.seq, location: start.location,
        visibility: 'visible', data: project(state, start.location) }
    },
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

  function Run({ node, openChild, inspect }) {
    const run = node.data
    const [now, setNow] = useState(Date.now)
    useEffect(() => {
      if (run.status !== 'running') return
      const timer = setInterval(() => setNow(Date.now()), 1000)
      return () => clearInterval(timer)
    }, [run.status])
    const elapsed = (start, item) => duration(start, item.status === 'running' ? now : item.end)
    const finished = run.phases.filter(p => !['pending', 'running'].includes(p.status)).length
    const header = [run.status, elapsed(run.startedAt, run), run.phases.length && `${finished}/${run.phases.length} stages`,
      run.jobId && `Job ${run.jobId}`].filter(Boolean).join(' · ')
    return h('section', { style: box, 'data-run-status': run.status },
      h('div', { style: row }, h('strong', { style: { flex: 1 } }, run.name),
        inspect && button('Inspect', () => inspect(node.id))),
      h('details', { open: !inspect || run.status !== 'completed' || run.members.some(m => abnormal(m.outcome)) },
        h('summary', { style: { cursor: 'pointer' } }, header),
        run.phases.length > 0 && h('progress', { style: { width: '100%' }, 'aria-label': 'Finished stages', value: finished, max: run.phases.length }),
        run.phases.map(p => {
          const count = p.members.filter(m => m.status !== 'running').length
          const title = p.title === null ? 'Unassigned' : p.title || '(empty stage)'
          return h('details', { key: JSON.stringify(p.title), open: p.status === 'running' || abnormal(p.status),
            style: { borderTop: border, paddingBlock: 6 } },
          h('summary', { style: { cursor: 'pointer' } }, [title, p.status, elapsed(p.start, p),
            p.members.length && `${count}/${p.members.length} agents`].filter(Boolean).join(' · ')),
          p.members.map(m => h('div', { key: m.seq, style: row },
            m.childId ? button(`${m.label || `Agent ${m.seq}`} ↗`, () => openChild(m.childId)) : m.label || `Agent ${m.seq}`,
            h('span', null, m.status), h('small', null, elapsed(m.at, m)))))
        }),
        run.logs.length > 0 && h('details', null, h('summary', { style: { cursor: 'pointer' } }, `Log (${run.logs.length})`),
          h('pre', { style: code }, run.logs.join('\n'))),
        run.error && h('pre', { style: code }, String(run.error)),
        run.result !== undefined && h('pre', { style: code }, typeof run.result === 'string' ? run.result : JSON.stringify(run.result, null, 2))))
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

  function Panel({ sessionId, useTabInfo, useWorkflowChat, openChild }) {
    const { tab } = useTabInfo()
    const [selected, select] = useState(tab.navigation.params?.runId)
    useEffect(() => select(tab.navigation.params?.runId), [tab.navigation.revision])
    const chat = useWorkflowChat(value => value)
    const runs = chat?.nodes.values().filter(node => node.kind === kind).reverse() ?? []
    const current = runs.find(node => node.id === selected)
    const [visited, setVisited] = useState(!selected)
    return h('div', { style: { ...box, border: 'none', overflow: 'auto' } },
      h('div', { style: row }, button('Catalog', () => { setVisited(true); select(undefined) }),
        button(`Runs (${runs.length})`, () => select(runs[0]?.id), !runs.length)),
      selected && h('label', null, 'Session run', h('select', { style: field, value: selected, onChange: e => select(e.target.value) },
        !current && h('option', { value: selected }, selected),
        runs.map(node => h('option', { key: node.key, value: node.id }, `${node.data.name} · ${node.data.status} · ${node.id}`)))),
      selected && (current ? h(Run, { key: current.key, node: current, openChild }) : h('p', { role: 'status' }, 'Waiting for run events…')),
      (visited || !selected) && h('div', { hidden: !!selected }, h(Catalog, { key: sessionId, sessionId, launched: select })))
  }

  function apply(ctx) {
    ctx.uiConversation.events.register(definition)
    ctx.effect(() => ctx.sidebarRightTabs.register({ id: tabId, kind: tabId, keepMounted: true, title: () => 'Workflows',
      guide: [{ id: 'catalog', order: 65, title: () => 'Workflows', description: () => 'Edit, launch and inspect workflows' }] }), 'workflows: sidebar')
    const openChild = parentSessionId => childSessionId => ctx.uiWorkspace.openSession(
      ctx.sessions.subagentAddress(childSessionId) ?? { parentSessionId, childSessionId, mode: 'unknown' })
    ctx.slots.inject('conversation.chat.node', () => ctx.slots.register({
      name: 'conversation.chat.node', key: kind, inject: sessionId => ({ openChild: openChild(sessionId),
        inspect: runId => ctx.sidebarRight.openTabIn(sessionId, tabId, { params: { runId } }) }),
    }, Run))
    ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
      name: 'sidebar.right.pane.tab', key: tabId, inject: sessionId => ({ openChild: openChild(sessionId),
        hooks: { workflowChat: ctx.uiConversation.binding(sessionId).target('chat') } }),
    }, Panel))
  }
  return { inject: ['slots', 'uiConversation', 'uiWorkspace', 'sessions', 'sidebarRight', 'sidebarRightTabs'], apply }
} })
