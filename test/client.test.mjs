import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
const copy = value => JSON.parse(JSON.stringify(value))

// Exercise the real slot components without bringing React or a browser into the bundle's test closure.
function client() {
  const access = { allowed: true, mode: 'continuable', parent: 'parent' }
  const list = { projectionsBySession: { parent: { values: { subagentCatalog: [{ id:'child', mode:'continuable' }] } } } }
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
    get: name => name === 'remoteAccess' && { source: () => ({ getSnapshot: () => access.allowed }) },
    sessions: { binding: () => ({eventSource:{}}), list: {getSnapshot:()=>list},
      subagentAddress: childSessionId => ({parentSessionId:access.parent, childSessionId, mode:access.mode}) },
    uiWorkspace: { openSession(target) { opened.push(copy(target)) } },
    uiConversation: { events: { register(value) { definition = value } }, binding: id => ({ target: name => `${id}:${name}` }) },
  })
  return { access, list, definition, slots, tab, opened, tabs, requests, allow() { confirm = true },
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

function replay(definition, events, reason) {
  const turn = { turn: 1, end: reason && { data: { reason: { kind: reason } } } }
  return build(definition, [['run-start', { startedAt: 10, name: 'demo', callId: 'call',
    meta: { phases: [{ title: 'Build' }, { title: 'Check' }] } }], ...events], turn)
}
function build(definition, events, turn = {turn:1}, id='run') {
  const matches = events.map(([type,data,seq],i) => {
    const event = { type: `tool-workflow/${type}`, seq: seq ?? i+4, data: { runId:id,...data } }
    assert.deepEqual(copy(definition.match(event)), {id,role:'start'})
    return {event,location:{kind:'step',turn,step:{step:2}}}
  })
  return definition.buildViewNode({start:matches[0], matches, id, key:id})
}

const events = [['phase', { title: 'Build', at: 20 }], ['agent-start', { seq: 1, childId: 'child', label: 'Worker', labelSource:'explicit', phase: 'Build', at: 50 }],
  ['log', { message: 'working' }], ['phase', { title: 'Check', at: 200 }]]

test('session events fold across turn boundaries; terminal and interrupted cards replay without dispatch', () => {
  const host = client(), d = host.definition
  const project = (events, reason) => views(host,[replay(d,events,reason)]).chat
  assert.equal(d.match({ type: 'other' }), null)
  assert.equal(d.buildViewNode({}), null)
  assert.match(project(events).text,/running/)
  assert.match(project(events,'forked').text,/interrupted/)
  assert.match(project([...events,['run-end',{stopReason:'cancelled',at:400}]]).text,/1 cancelled/)
  const view = project([...events,['agent-end',{seq:1,outcome:'completed',at:600}],
    ['run-end',{stopReason:'completed',result:{ok:true},at:900}]])
  assert.match(view.text,/580ms/)
  assert.match(view.text,/700ms/)
  assert.match(view.text,/"ok": true/)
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
    useWorkflowEvents: () => [], useTabInfo: () => ({ tab: { navigation: tabs[0][2] } }), useWorkflowChat: fn => fn({ nodes: { values: () => [node] } }) })
  const detail = all(sidebar).find(item => item?.type === card.component)
  button(render(detail.type, detail.props), 'Worker ↗').onClick()
  assert.deepEqual(opened, Array(2).fill({ parentSessionId: 'parent', childSessionId: 'child', mode: 'continuable' }))
})

test('catalog refuses invalid arguments and unconfirmed writes; launch uses saved name, scope and JSON input', async () => {
  const host = client()
  const panel = host.slots['sidebar.right.pane.tab']
  const sidebar = host.render(panel.component, { sessionId: 'parent', useWorkflowEvents: () => [], useTabInfo: () => ({ tab: { navigation: {} } }), useWorkflowChat: () => undefined })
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

function views(host, nodes, history=[], items=[{id:'child',status:'done'}], shown=items, sessionId='parent') {
  const card = host.slots['conversation.chat.node'], native = host.slots['conversation.session.panel.activity.rows']
  const props = { sessionId, useWorkflowEvents: fn => fn({ entries: history.map(event=>({event})) }),
    useSessions: fn=>fn(host.list), useWorkflowChat: fn=>fn({ nodes:{values:()=>nodes} }) }
  function describe(tree) {
    const flat = all(tree)
    return { tree, text: flat.filter(x=>typeof x==='string').join(' '),
      headers: flat.filter(x=>x?.type==='details').map(x=>[x.children[0].children[0],x.props?.open]),
      rows:flat.filter(x=>x?.type==='native').map(x=>x.props) }
  }
  const chat = describe({ children:nodes.map(node=>host.render(card.component,{...props,...card.inject(sessionId),node})) })
  const rows = items.map(i=>({...i,withLabels:labels=>({...i,text:labels.get(i.id)??i.text})}))
  const { children } = host.render(native.component,{...props,items:rows,shown,renderRow:item=>({type:'native',props:item,children:[item.text]})})
  for(const li of children) if(li.type==='li') {
    const run=li.children[0]; li.children=[host.render(run.type,run.props)]
  }
  return {chat,panel:describe({children})}
}
const start = ['run-start',{name:'demo',callId:'call'}]
const phase = (round,title='verify',order) => ['phase',{title,round},order]
const attempt = (round,childId='child',seq=1,phase='verify') => ['agent-start',{childId,seq,phase,round}]
const end = (outcome='completed', childId='child',seq=1) => ['agent-end',{childId,seq,outcome}]
const stop = stopReason => ['run-end',{stopReason}]
function both(host, events, history, items) {
  return Object.values(views(host,[build(host.definition,events)],history,items))
}
test('current and live paths overlap; replay, re-entry and empty batch gaps',()=>{
  const host=client(), events=[start,phase(1),attempt(1),phase(2)]
  for(const view of both(host,events)) {
    assert.deepEqual(view.headers.map(h=>h[1]),[true,true,true,true,true])
    assert.match(view.text,/Round 2 · running · 0\/0 agents/)
  }
  events.push(end(),phase(1,'verify',5))
  for(const view of both(host,events)) assert.deepEqual(view.headers.map(h=>h[1]),[true,false,false,true,true])
  events.push(phase(1))
  for(const view of both(host,events)) assert.match(view.text,/Round 1 · running/)
  events.push(stop('completed'))
  for(const view of both(host,events)) assert.ok(view.headers.every(h=>!h[1]))
  assert.equal(both(host,events,[],[])[1].headers.length,0)
})
test('malformed rounds and namesakes remain separate from unassigned and other runs',()=>{
  const host=client(), events=[start,['agent-start',{childId:'child',seq:1}],phase('2','Unassigned')]
  for(const view of both(host,events)) {
    assert.match(view.text,/0\/2 stages/)
    assert.doesNotMatch(view.text,/Round/)
    assert.equal(view.headers.filter(h=>h[0].startsWith('Unassigned')).length,2)
  }
  host.list.projectionsBySession.parent.values.subagentCatalog.push({id:'B',mode:'continuable'})
  const second=build(host.definition,[start,attempt(2,'B')],{},'run2')
  const nodes=[build(host.definition,events),second]
  for(const view of Object.values(views(host,nodes,[],[{id:'child'},{id:'B'}]))) assert.equal(view.text.match(/demo /g).length,4)
})

const history = (type,data,seq=50)=>({type,data,seq})
const turnEnd = (kind,seq)=>history('turn/end',{turn:1,reason:{kind}},seq)
const detached = ['run-start',{name:'demo',jobId:'job',callId:'call'}]
const settled = (status,extra={},seq)=>history('job/settled',{owner:'parent',jobId:'job',kind:'workflow',producerReported:true,status,...extra},seq)
function checkBoth(host,events,history,pattern,items) {
  const d=host.definition
  const live=host.live??={id:'run',key:'run',matches:[],entries:[],next:10}
  for(const [type,data,seq=live.next++] of events) {
    const event={type:`tool-workflow/${type}`,seq,data:{runId:'run',...data}}
    if(live.entries.some(e=>e.seq===seq))continue
    live.entries.push(event)
    const match={...d.match(event),event,location:{kind:'step',turn:{turn:1},step:{step:2}}}
    live.matches.push(match)
    if(!live.start || seq<live.matches.at(-2).event.seq) {
      live.matches.sort((a,b)=>a.event.seq-b.event.seq)
      live.start=live.matches[0]
      live.state=d.start(live,live.start)
      for(const m of live.matches.slice(1))live.state=d.update(live,m)
    } else live.state=d.update(live,match)
    live.node=d.buildViewNode(live)
  }
  live.entries.push(...history)
  live.entries.sort((a,b)=>a.seq-b.seq)
  const current=Object.values(views(host,[live.node],live.entries,items))
  const fresh=client()
  fresh.list.projectionsBySession=copy(host.list.projectionsBySession)
  const ordered=live.entries.filter(e=>fresh.definition.match(e)).map(e=>[e.type.slice('tool-workflow/'.length),e.data,e.seq])
  const replayed=both(fresh,ordered,live.entries,items)
  current.forEach((v,i)=>{
    assert.deepEqual(v.headers,replayed[i].headers)
    assert.equal(v.text,replayed[i].text)
    assert.deepEqual(v.rows,replayed[i].rows)
    assert.match(v.headers[0][0],pattern)
  })
  return current
}
test('terminal status is independent of retries, duplicate delivery, and verdict text',()=>{
  const host=client(), items=[{id:'child',status:'done'},{id:'retry',status:'done'}]
  host.list.projectionsBySession.parent.values.subagentCatalog.push({id:'retry',mode:'continuable'})
  const a=attempt(1), b=attempt(1,'retry',2)
  for(const [,d] of [a,b]) Object.assign(d,{labelSource:'explicit',label:'<b>check</b>'})
  const events=[start,phase(1),a,end('failed'),b]
  checkBoth(host,events,[],/running.*1\/2 agents · 1 failed/,items)
  const late=[end('completed','retry',2),['run-end',{stopReason:'completed',result:'BLOCK',error:'RAW'}],[...a,12],[...end('failed'),13]]
  const [chat,panel]=checkBoth(host,late,[],/completed.*2\/2 agents · 1 failed$/,items)
  for(const view of [chat,panel]) {
    assert.equal(view.headers.length,3)
    for(const [label,open] of view.headers) {
      assert.equal(open,false);assert.match(label,/2\/2 agents · 1 failed$/);assert.doesNotMatch(label,/RAW|BLOCK/)
    }
    assert.equal(all(view.tree).filter(x=>x?.type==='b').length,0)
    assert.match(view.text,/<b>check<\/b>.*failed.*<b>check<\/b>.*completed/)
  }
  assert.deepEqual(panel.rows.map(i=>[i.id,i.status]),[['child','done'],['retry','done']])
  for(const btn of all(chat.tree).filter(n=>n?.type==='button'&&n.children[0].includes('check')))btn.props.onClick()
  assert.deepEqual(host.opened.map(a=>a.childSessionId),['child','retry'])
})
test('provisional outcomes settle once; late ends never reopen runs',()=>{
  for(const reason of ['completed','cancelled','error']) {
    const host=client(), events=[start,attempt(1),stop(reason)]
    checkBoth(host,events,[],reason==='cancelled'?/cancelled.*1\/1 agents · 1 cancelled/:reason==='error'?/failed.*1\/1 agents · 1 interrupted/:/completed.*1\/1 agents · 1 interrupted/)
    for(const v of checkBoth(host,[end('failed')],[],/1\/1 agents · 1 failed/))assert.ok(v.headers.every(h=>!h[1]))
  }
})
test('partial history backfills name, binding and path without inferring an outcome',()=>{
  const host=client(), lone=end('failed','child',3)
  Object.assign(lone[1],{round:3,phase:'wrong',label:'PRIVATE'})
  for(const v of checkBoth(host,[lone],[],/incomplete.*1\/1 agents · 1 failed/)) {
    assert.match(v.text,/Workflow child 3/);assert.doesNotMatch(v.text,/PRIVATE/)
  }
  for(const v of checkBoth(host,[[...start,8]],[],/running.*1\/1 agents/))assert.match(v.text,/demo child 3/)
  for(const [a,b] of [[0,3],[2,null]]) for(const prepend of [false,true]) {
    const h=client(), s=[...attempt(a,'child',3),9], e=['agent-end',{...lone[1],round:b},10]
    checkBoth(h,prepend?[e]:[[...start,8],s],[],prepend?/incomplete.*1 failed/:/running.*0\/1/)
    for(const v of checkBoth(h,prepend?[[...start,8],s]:[e],[],/1\/1 agents · 1 failed/)) {
      assert.doesNotMatch(v.text,/wrong|Round 3/);assert.equal(v.text.includes('Round 2'),a===2)
    }
  }
  for(const binding of [start,detached]) {
    const h=client()
    const [,panel]=checkBoth(h,[phase(1),attempt(1)],[turnEnd('completed')],/incomplete.*0\/1 agents · 1 unresolved/,[{id:'child',status:'running'}])
    assert.match(panel.text,/native running/)
    checkBoth(h,[[...binding,9]],[],binding===start?/incomplete.*1\/1 agents · 1 interrupted/:/running.*0\/1 agents/)
  }
})
test('sequence-only failures lose provisional attribution when no longer unique',()=>{
  const host=client(), e=['agent-end',{seq:2,outcome:'failed'}]
  checkBoth(host,[attempt(1),e],[],/0\/1 agents · 1 unresolved · 1 unmatched errors/)
  checkBoth(host,[[...attempt(1,'a',2),9]],[],/1\/2 agents · 1 failed · 1 unresolved/)
  checkBoth(host,[[...attempt(1,'b',2),8]],[],/0\/3 agents · 3 unresolved · 1 unmatched errors/)
  checkBoth(host,[[...start,7]],[],/running.*0\/3 agents · 1 unmatched errors/)
})
test('detached jobs use only owned JS settlement, not caller termination or disconnect',()=>{
  const host=client(),events=[detached,phase(1),attempt(1)]
  for(const extra of [{owner:'other'},{kind:'durable'},{jobId:'other'}])checkBoth(client(),events,[turnEnd('interrupted'),settled('failed',extra,51)],/running.*0\/1/)
  for(const [status,expected] of [['completed','completed'],['failed','failed'],['killed','cancelled'],[null,'incomplete']]) {
    const job=settled(status??'failed',{producerReported:status!==null},15)
    const pattern=new RegExp(`^${expected}.*1/1 agents · 1 ${status==='killed'?'cancelled':'interrupted'}`)
    for(const runFirst of [false,true]) {
      const h=client(), done=/completed.*1\/1 agents · 1 failed/
      checkBoth(h,events,[turnEnd('aborted',13)],/running.*0\/1/)
      if(runFirst)checkBoth(h,[[...stop('completed'),14]],[],/completed.*1 interrupted/)
      checkBoth(h,[],[job],runFirst?/completed.*1 interrupted/:pattern)
      checkBoth(h,[[...end('failed'),16]],[],runFirst?done:new RegExp(`^${expected}.*1/1 agents · 1 failed`))
      if(!runFirst)checkBoth(h,[[...stop('completed'),17]],[],done)
    }
  }
  checkBoth(host,events,[],/running.*0\/1/)
  checkBoth(host,[],[history('session/end-seed',{},13)],/^incomplete · 1\/1 stages · 1\/1 agents · 1 interrupted/)
  checkBoth(host,[[...end(),14],[...stop('completed'),15]],[],/completed.*1\/1 agents( · Job job)?$/)
  assert.equal(host.definition.match(history('durable/run-start',{runId:'other'})),null)
})
test('only proven display labels survive replay, including explicit first lines',()=>{
  for(const [label,labelSource] of [['PRIVATE'],['PRIVATE','prompt'],['  ','explicit'],['first line','explicit']]) {
    const a=attempt(1); Object.assign(a[1],{label,labelSource})
    for(const v of checkBoth(client(),[start,a,end('failed')],[],/1 failed/)) {
      assert.doesNotMatch(v.text,/PRIVATE/)
      assert.match(v.text,label==='first line'?/first line/:/demo child 1/)
    }
  }
})
test('selection rechecks ownership, mode and access; inherited events stay inert',()=>{
  const host=client(), events=[detached,end('failed')]
  const [chat]=both(host,events)
  const click=button(chat.tree,'demo child 1 ↗').onClick
  click()
  host.access.allowed=false; click()
  host.access.allowed=true;host.access.mode='unknown';click()
  host.access.mode='continuable';host.access.parent='other';click()
  host.access.parent='parent';host.list.projectionsBySession.parent.state='error';click()
  assert.equal(host.opened.length,1)
  const [fork,panel]=both(host,events,[history('session/end-seed',{inherited:true}),settled('completed')])
  assert.match(fork.text,/interrupted/);assert.doesNotMatch(fork.text,/↗/)
  assert.equal(panel.headers.length,0)
  assert.equal(host.requests.length,0)
})
test('rowless live summary drains without inventing actions or dropping totals',()=>{
  const host=client(),events=[start,phase(1),attempt(1,'delayed',2),phase(2),attempt(2)]
  let panel=both(host,events)[1]
  assert.match(panel.text,/Round 1 · running · 0\/1 agents/)
  assert.deepEqual(panel.rows.map(r=>r.id),['child'])
  events.push(end('failed','delayed',2))
  panel=both(host,events)[1]
  assert.doesNotMatch(panel.text,/Round 1/);assert.match(panel.text,/1\/2 agents · 1 failed/)
  events.push(end(),stop('completed'))
  for(const status of ['done','running','done']) {
    const [chat,panel]=both(host,events,[],[{id:'child',status}])
    assert.equal(panel.headers[0][0].includes('native running'),status==='running')
    for(const v of [chat,panel]) {
      assert.equal(v.headers[0][1],false);assert.match(v.text,/2\/2 agents · 1 failed/)
    }
  }
})
test('foreground settlement requires matching turn and call, never rendered text',()=>{
  const host=client(), events=[start,phase(1),attempt(1)]
  const call=history('tool/call',{turn:1,step:2,callId:'call',name:'run_workflow'},5)
  const result=(turn=1,callId='call',isError=false,step=2,seq=15)=>history('tool/result',{turn,step,message:{source:{kind:'tool',callId},toolCallId:callId,isError,content:[{type:'text',text:'completed'}]}},seq)
  checkBoth(host,events,[call],/^running.*0\/1 agents/)
  const success=/^completed.*1\/1 agents · 1 interrupted/
  const original={...result(),surfaceOp:'append',sourceEventSeqs:[call.seq]}
  checkBoth(host,[],[original],success)
  const pruned={...original,seq:17,surfaceOp:{op:'replace',startSeq:15,endSeq:15},sourceEventSeqs:[15]}
  checkBoth(host,[],[history('compaction/prune',{shadowedSeqs:[15]},16),pruned],success)
  checkBoth(host,[],[turnEnd('completed',18)],success)
  checkBoth(host,[],[history('tool/call',{...call.data,step:1,name:'read'},1),result(1,'call',false,1,2)],success)
  checkBoth(host,[[...end('failed'),19]],[],/^completed.*1 failed/)
  checkBoth(host,[[...stop('error'),20]],[],/^failed.*1\/1 agents · 1 failed/)
  for(const [history,pattern] of [
    [[call,{...call,seq:6},original,pruned,turnEnd('completed')],/^incomplete.*1 interrupted/],
    [[call,result(2),result(1,'other',false,2,16),result(1,'call',false,3,17)],/^running.*0\/1 agents/],
    [[call,result(1,'call',true)],/^incomplete.*1 interrupted/],
    [[turnEnd('completed')],/^incomplete.*1 interrupted/],
    [[turnEnd('aborted')],/^cancelled.*1 cancelled/],
    [[turnEnd('interrupted')],/^interrupted.*1 interrupted/],
  ]) {
    const h=client()
    checkBoth(h,events,[],/^running.*0\/1/)
    checkBoth(h,[],history,pattern)
  }
  checkBoth(client(),[detached,...events.slice(1)],[call,result(),turnEnd('completed')],/^running.*0\/1/)
})
test('first numbered stage or attempt replaces declarations with distinct observed paths',()=>{
  const events=[['run-start',{name:'demo',meta:{phases:['setup','verify','fix','unused',' '].map(title=>({title}))}}],
    phase(undefined,'setup'),attempt(undefined,'child',1,'setup'),end()]
  for(const first of [attempt(1,'pending',2),phase(1)]) {
    const host=client()
    for(const v of checkBoth(host,events,[],/0\/5 stages/))assert.doesNotMatch(v.text,/unused|fix/)
    checkBoth(host,[first],[],first[0]==='phase'?/1\/2 stages/:/0\/2 stages/)
    if(first[0]==='phase') {
      checkBoth(host,[phase(2),phase(1)],[],/2\/3 stages/)
      checkBoth(host,[stop('completed')],[],/3\/3 stages/)
    }
  }
})
