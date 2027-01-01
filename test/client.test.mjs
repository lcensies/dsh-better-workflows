import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
const copy = value => JSON.parse(JSON.stringify(value))

// Exercise the real slot components without bringing React or a browser into the bundle's test closure.
function client() {
  const states = new Map(), slots = {}, requests = [], opened = [], tabs = []
  let cursor, state, definition, plugin, tab, confirm = false
  const react = {
    createElement(type, props, ...children) { return { type, props, children: children.flat() } },
    useState(initial) {
      const i = cursor++
      if (!(i in state)) state[i] = typeof initial === 'function' ? initial() : initial
      return [state[i], value => { state[i] = value }]
    },
    useEffect() {},
  }
  const window = { confirm: () => confirm, __ModuleLoader__: { load({ id, factory }) {
    assert.equal(id, 'dsh-workflows')
    plugin = factory(name => { assert.equal(name, 'react'); return react })
  } } }
  vm.runInNewContext(source, { window, async fetch(url, opts) {
    assert.equal(url, '/dsh-workflows')
    assert.equal(opts.method, 'POST')
    const payload = JSON.parse(opts.body)
    requests.push(payload)
    const fixture = { name: 'fixture', scope: 'repo', description: 'example' }
    const replies = { list: { workflows: [fixture] }, read: { scope: 'repo', meta: { description: 'example' }, script: 'return 1' },
      save: { scope: 'repo' }, run: { runId: 'run' } }
    return { ok: true, json: () => replies[payload.action] }
  } })
  plugin.apply({
    effect: fn => fn(),
    slots: { inject: (_, fn) => fn(), register(options, component) { slots[options.name] = { ...options, component } } },
    sidebarRightTabs: { register(value) { tab = value } },
    sidebarRight: { openTabIn(...args) { tabs.push(copy(args)) } },
    sessions: { subagentAddress: () => undefined },
    uiWorkspace: { openSession(target) { opened.push(copy(target)) } },
    uiConversation: { events: { register(value) { definition = value } }, binding: id => ({ target: name => `${id}:${name}` }) },
  })
  return { definition, slots, tab, opened, tabs, requests, allow() { confirm = true },
    render(component, props) {
      cursor = 0
      if (!states.has(component)) states.set(component, [])
      state = states.get(component)
      return component(props)
    } }
}

function all(node) {
  return node?.children ? [node, ...node.children.flatMap(all)] : [node]
}
function button(tree, label) {
  return all(tree).find(n => n?.type === 'button' && n.children[0] === label).props
}

function replay(definition, events, reason = 'completed') {
  const start = { event: { type: 'tool-workflow/run-start', seq: 4, data: { runId: 'run', startedAt: 10, name: 'demo',
    meta: { phases: [{ title: 'Build' }, { title: 'Check' }] } } }, location: { kind: 'turn', turn: { end: { data: { reason: { kind: reason } } } } } }
  assert.deepEqual(copy(definition.match(start.event)), { id: 'run', role: 'start' })
  let state = definition.start({}, start)
  for (const [type, data] of events) {
    const event = { type: `tool-workflow/${type}`, data: { runId: 'run', ...data } }
    assert.deepEqual(copy(definition.match(event)), { id: 'run', role: 'update' })
    state = definition.update({ state }, { event })
  }
  return definition.buildViewNode({ start, state, id: 'run', key: 'key' })
}

const events = [['phase', { title: 'Build', at: 20 }], ['agent-start', { seq: 1, childId: 'child', label: 'Worker', phase: 'Build', at: 50 }],
  ['log', { message: 'working' }], ['phase', { title: 'Check', at: 200 }]]

test('session events fold across turn boundaries; terminal and interrupted cards replay without dispatch', () => {
  const { definition: d } = client()
  assert.equal(d.match({ type: 'other' }), null)
  assert.equal(d.buildViewNode({}), null)
  assert.equal(replay(d, events).data.status, 'running')
  assert.equal(replay(d, events, 'forked').data.phases[0].members[0].status, 'interrupted')
  assert.equal(replay(d, [...events, ['run-end', { stopReason: 'cancelled', at: 400 }]]).data.phases[0].members[0].status, 'cancelled')
  const node = replay(d, [...events, ['agent-end', { seq: 1, outcome: 'completed', at: 600 }],
    ['run-end', { stopReason: 'completed', result: { ok: true }, at: 900 }]])
  assert.equal(node.data.phases[0].end, 600)
  assert.equal(node.data.phases[1].end, 900)
  assert.equal(node.data.result.ok, true)
})

test('inline and sidebar use one projection and navigate failed children with host session addresses', () => {
  const { definition, slots, tab, opened, tabs, render } = client()
  const node = replay(definition, [...events, ['agent-end', { seq: 1, outcome: 'failed', at: 300 }],
    ['run-end', { stopReason: 'error', error: 'failed fixture', at: 2010 }]])
  const card = slots['conversation.chat.node']
  const panel = slots['sidebar.right.pane.tab']
  assert.equal(card.key, node.kind)
  assert.equal(panel.key, tab.id)
  const tree = render(card.component, { node, ...card.inject('parent') })
  const labels = all(tree).filter(x => typeof x === 'string').join(' ')
  assert.match(labels, /failed · 2s · 2\/2 stages/)
  assert.match(labels, /working failed fixture/)
  button(tree, 'Worker ↗').onClick()
  button(tree, 'Inspect').onClick()
  assert.deepEqual(tabs, [['parent', tab.kind, { params: { runId: 'run' } }]])
  const injected = panel.inject('parent')
  assert.equal(injected.hooks.workflowChat, 'parent:chat')
  const sidebar = render(panel.component, { ...injected, sessionId: 'parent',
    useTabInfo: () => ({ tab: { navigation: tabs[0][2] } }), useWorkflowChat: fn => fn({ nodes: { values: () => [node] } }) })
  const detail = all(sidebar).find(item => item?.type === card.component)
  button(render(detail.type, detail.props), 'Worker ↗').onClick()
  assert.deepEqual(opened, Array(2).fill({ parentSessionId: 'parent', childSessionId: 'child', mode: 'unknown' }))
})

test('catalog refuses invalid arguments and unconfirmed writes; launch uses saved name, scope and JSON input', async () => {
  const host = client()
  const panel = host.slots['sidebar.right.pane.tab']
  const sidebar = host.render(panel.component, { sessionId: 'parent', useTabInfo: () => ({ tab: { navigation: {} } }), useWorkflowChat: () => undefined })
  const catalog = all(sidebar).find(item => item?.type?.name === 'Catalog')
  const { render } = host
  let launched
  const view = () => render(catalog.type, { sessionId: 'parent', launched: id => { launched = id } })
  const click = label => button(view(), label).onClick()
  const edit = (index, value) => all(view()).filter(n => n?.type === 'textarea')[index].props.onChange({ target: { value } })
  await click('Refresh')
  await click('fixture · repo')
  edit(2, '[]')
  await click('Run saved')
  edit(1, 'return args.n')
  assert.equal(button(view(), 'Run saved').disabled, true)
  edit(2, '{')
  await click('Save')
  assert.ok(all(view()).includes('Arguments: invalid JSON'))
  edit(2, '{"n": 2}')
  await click('Save')
  assert.deepEqual(host.requests.map(r => r.action), ['list', 'read'])
  host.allow()
  await click('Save')
  await click('Run saved')
  assert.equal(launched, 'run')
  assert.deepEqual(host.requests[2], { action: 'save', sessionId: 'parent', name: 'fixture', scope: 'repo',
    meta: { description: 'example' }, script: 'return args.n', overwrite: true })
  assert.deepEqual(host.requests.at(-1), { sessionId: 'parent', action: 'run', name: 'fixture', scope: 'repo', args: { n: 2 } })
})
