import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir, availableParallelism } from 'node:os'
import { installRuntime, startWorkflow } from '../runtime.mjs'
import { Session } from '@deepseek-ai/dsh-session-store'
import { ArraySessionData } from '@deepseek-ai/dsh-session-data'
import { validateStoredEvents } from '@deepseek-ai/dsh-session-persistence'
import { apply, saveWorkflow, readWorkflow } from '../index.mjs'

const meta = { name: 'synthetic', description: 'fixture' }
const completed = text => ({ stopReason: 'completed', output: [{ type: 'text', text }] })
const slots = Math.min(16, Math.max(1, availableParallelism() - 2))

function fixture(answer = () => completed('ok')) {
  const cwd = mkdtempSync(join(tmpdir(), 'dsh-workflow-runtime-'))
  mkdirSync(join(cwd, '.git'))
  const tools = new Map(), events = [], calls = [], disposed = [], jobs = []
  const controller = new AbortController()
  const data = new ArraySessionData({header:{id:'owner'},events:[],inheritedEventCount:0})
  const session = new Session(data, 'create')
  const append = data.append.bind(data)
  data.append = rows => { append(rows); for (const row of rows) events.push({ type:row.type, ...row.data }) }
  const agent = { id: 'owner', session }
  const exec = { agent, signal: controller.signal, callId: 'invocation', rootCallId: 'root' }
  const ctx = {
    tools: { register: t => tools.set(t.name, t), executable: name => tools.get(name) },
    systemPrompt: { section() {} }, workingDirectory: { ensure: async () => cwd },
    subagents: {
      getProvider: name => name === 'spawn' ? {} : undefined,
      async startActivation(spec) {
        calls.push(spec)
        const childId = `child-${calls.length}`
        return { childId, result: Promise.resolve(answer(spec)), dispose: async () => { disposed.push(childId) } }
      },
    },
    jobs: { start(spec) {
      const log = [], progress = []
      const handle = spec.run({ id: 'job-1', append: line => log.push(line), updateProgress: line => progress.push(line) })
      jobs.push({ ...spec, ...handle, log, progress })
      return 'job-1'
    } },
  }
  installRuntime(ctx)
  const run = (script, extra) => tools.get('workflow').execute({ meta, script, ...extra }, exec)
  return { ctx, cwd, run, exec, controller, tools, events, calls, disposed, jobs }
}

test('temporary repo shadows temporary global; named and inline results agree', async () => {
  const { ctx, cwd, exec, tools, run } = fixture()
  const globalDir = join(cwd, 'global')
  const script = 'return { doubled: args.n * 2 }'
  saveWorkflow(globalDir, meta.name, meta, 'return -1')
  saveWorkflow(join(cwd, '.dsh/workflows'), meta.name, meta, script)
  apply(ctx, { globalDir, workflowTool: 'workflow' })
  const args = { n: 9 }
  const named = await tools.get('run_workflow').execute({ name: meta.name, args }, exec)
  const inline = await run(script, { args })
  assert.deepEqual(named, { kind: 'foreground', agentsStarted: 0, runId: named.runId, result: { doubled: 18 } })
  assert.deepEqual(inline, { ...named, runId: inline.runId })
  assert.notEqual(named.runId, inline.runId)
  assert.equal(readWorkflow(globalDir, meta.name).script.trim(), 'return -1')
  ctx.tools.executable = () => undefined
  await assert.rejects(tools.get('run_workflow').execute({ name: meta.name }, exec), /not available/)
})

test('caller inherits parent and cwd; structured responses are checked, failures become null', async () => {
  const { run, events, calls, disposed, exec, cwd } = fixture(({ label }) => ({
    good: completed('{"ok":true}'), invalid: completed('{"ok":0}'),
    failed: { stopReason: 'error', output: [] },
  })[label])
  const result = await run(`phase('first'); log('working');
    const schema = {type:'object',properties:{ok:{type:'boolean'}}, required:['ok']}
    return parallel(['good','invalid','failed'].map(label => () => agent(label, {schema,label,provider:'route',model:'model'})))`)
  assert.deepEqual(result.result, [{ ok: true }, null, null])
  assert.equal(result.agentsStarted, 3)
  for (const spec of calls) {
    assert.equal(spec.parent, exec.agent)
    assert.equal(spec.delivery, 'caller')
    assert.equal(spec.cwd, cwd)
    assert.deepEqual(spec.agentOptions, { provider: 'route', model: 'model' })
    assert.match(spec.prompt[0].text, /"required"/)
  }
  assert.equal(disposed.length, 3)
  assert.equal(events[0].callId, 'root')
  assert.equal(events[1].title, 'first')
  assert.equal(events[2].message, 'working')
  const { session } = exec.agent
  const stored = validateStoredEvents(session.header, JSON.parse(JSON.stringify(session.snapshotEvents())))
  assert.deepEqual(stored.filter(e => e.ignorable).map(e => e.type), ['plugin:tool-workflow/phase', 'plugin:tool-workflow/log'])
  assert.equal(events.find(e => e.outcome === 'failed').childId, 'child-2')
  assert.equal(events.at(-1).stopReason, 'completed')
  assert.ok(events.every(e => e.runId === result.runId && Number.isFinite(e.at)))
})

test('pipeline advances independently in input order, skips thrown items, parallel isolates ordinary throws', async () => {
  const { run, calls } = fixture(({ prompt }) => completed(prompt[0].text))
  const { result } = await run(`let unblock; const gate = new Promise(r => unblock=r)
    const values = await pipeline(['a','b','c'], async item => {
      if(item==='b') throw Error('drop'); if(item==='a') await gate; return item+'!'
    }, async (prev,item,index) => {if(item==='c') unblock(); return agent(prev+item+index)})
    return [values, await parallel([()=>{throw 1},()=>9])]`)
  assert.deepEqual(result, [['a!a0', null, 'c!c2'], [null, 9]])
  assert.deepEqual(calls.map(c => c.prompt[0].text), ['c!c2', 'a!a0'])
})

test('worker cannot access files, network, timers or Node APIs; hook and result errors stay fatal', async () => {
  const { run, calls } = fixture()
  for (const [script, pattern] of [
    ['return process.env', /process is not defined/], ['return require("node:fs")', /require is not defined/],
    ['await import("node:fs")', /import|callback/i], ['return fetch("https://invalid.invalid")', /fetch is not defined/],
    ['setTimeout(()=>{},1)', /setTimeout is not defined/], ['return agent.constructor("return 42")()', /code generation/i],
    ['return parallel([()=>agent("x",{typo:true})])', /not recognized/],
    ['return agent("x",{schema:{type:"array"}})', /supported subset/],
    ['return pipeline(Array(4097),x=>x)', /per-call cap/], ['return {x:undefined}', /plain JSON/],
  ]) await assert.rejects(run(script), pattern)
  assert.equal(calls.length, 0)
})

test('remaining host capacity caps the FIFO; foreground abort drains a late startup', async () => {
  const started = Promise.withResolvers(), release = Promise.withResolvers()
  const { ctx, run, controller, calls, disposed, events } = fixture()
  ctx.subagents.capacityOf = () => ({ limit: 3, running: 2 })
  const activate = ctx.subagents.startActivation
  ctx.subagents.startActivation = async spec => {
    started.resolve()
    await release.promise
    return activate(spec)
  }
  const running = run('return parallel([()=>agent("first"),()=>agent("second")])')
  await started.promise
  controller.abort()
  release.resolve()
  await assert.rejects(running, { name: 'AbortError' })
  assert.equal(calls.length, 1)
  assert.deepEqual(disposed, ['child-1'])
  assert.equal(events.at(-1).stopReason, 'cancelled')
})

test('child cap, synchronous timeout and provider faults do not return partial results', async () => {
  const { ctx, exec, run, events, jobs } = fixture()
  const start = script => startWorkflow(ctx, { script, meta, parent: exec.agent, maxTotalAgents: 1 })
  assert.equal((await start('await agent("one"); return agent("two")').result).errorCode, 'AGENT_CAP')
  await assert.rejects(run('return {', { run_in_background: true }), /does not parse/)
  assert.equal(jobs.length, 0)
  await assert.rejects(run('return 0', { meta: { ...meta, unknown: true } }), /unknown/)
  ctx.subagents.startActivation = async () => { throw Error('admission denied') }
  await assert.rejects(run('return parallel([()=>agent("x")])'), /admission denied/)
  assert.equal(events.at(-1).stopReason, 'error')
  await assert.rejects(run('while(true){}'), /timed out/)
})

test('background completion delivers the rendered result; a kill drains active children and never starts queued ones', { timeout: 15000 }, async () => {
  const ready = Promise.withResolvers()
  let count = 0
  const { run, calls, disposed, events, jobs, controller } = fixture(() => {
    if (++count === slots) ready.resolve()
    return new Promise(() => {})
  })
  const bg = { run_in_background: true }
  const first = await run(`phase('work');log('detail');return 42`, bg)
  assert.deepEqual(first, { kind: 'background', jobId: 'job-1', runId: first.runId })
  assert.equal(jobs[0].owner, 'owner')
  assert.deepEqual(jobs[0].toolCall, { callId: 'invocation', rootCallId: 'root' })
  assert.match((await jobs[0].done).result, /Return value:\n42/)
  assert.deepEqual(jobs[0].progress, ['work'])
  assert.match(jobs[0].log.join(''), /detail/)
  await run('throw Error("expected failure")', bg)
  assert.equal((await jobs[1].done).status, 'failed')
  await run('return parallel(Array.from({length:32},()=>()=>agent("wait")))', bg)
  controller.abort()
  await ready.promise
  jobs[2].cancel('killed')
  assert.deepEqual(await jobs[2].done, { status: 'killed' })
  assert.equal(calls.length, slots)
  assert.ok(calls.every(c => c.signal.aborted))
  assert.equal(disposed.length, slots)
  assert.equal(events.filter(e => e.outcome === 'cancelled').length, slots)
  assert.equal(events.at(-1).stopReason, 'cancelled')
})

test('phase state snapshots before FIFO admission; labels never default to prompt text', async () => {
  const { ctx, run, calls, jobs, events } = fixture(({ label }) => label.endsWith('2') ? { stopReason: 'error' } : completed('ok'))
  ctx.subagents.capacityOf = () => ({ limit: 1, running: 0 })
  const {runId}=await run(`phase('verify', 1)
    for (const bad of [0,-1,1.5,'1',null,9007199254740992]) {
      try { phase('bad', bad); throw Error('accepted') } catch(e) { if(e.code !== 'INVALID_ARGUMENT') throw e }
    }
    try { ['bad'].forEach(phase) } catch(e) { if(e.code !== 'INVALID_ARGUMENT') throw e }
    const pending = parallel([()=>agent(args.prompt), ()=>agent(args.prompt,{phase:'override',label:' '}),
      async ()=>{await Promise.resolve();return agent(args.prompt,{label:'Job'})}])
    phase('verify', Number.MAX_SAFE_INTEGER)
    await pending
    ;['cleanup','end'].forEach(title => phase(title))
    await agent('explicit',{label:'explicit'})`, { run_in_background:true, args:{prompt:'PRIVATE_MARK\nsecond'} })
  assert.equal((await jobs[0].done).status,'completed')
  assert.deepEqual(calls.map(c=>c.label), ['synthetic child 1','synthetic child 2','Job','explicit'])
  assert.ok(calls.slice(0,3).every(c=>c.prompt[0].text==='PRIVATE_MARK\nsecond'))
  assert.deepEqual(events.filter(e=>e.title).map(e=>[e.title,e.round]), [['verify',1],['verify',Number.MAX_SAFE_INTEGER],['cleanup',undefined],['end',undefined]])
  for (const type of ['agent-start','agent-end']) {
    const rows = events.filter(e=>e.type===`tool-workflow/${type}`)
    assert.deepEqual(rows.map(e=>[e.phase,e.round]), [['verify',1],['override',1],['verify',Number.MAX_SAFE_INTEGER],['end',undefined]])
    assert.deepEqual(rows.map(e=>e.label),calls.map(c=>c.label))
    assert.deepEqual(rows.map(e=>e.labelSource),['fallback','fallback','explicit','explicit'])
  }
  const starts = new Map(), titles = [], outcomes = []
  for (const {type,runId:id,title,seq,childId,outcome,stopReason} of events) {
    assert.equal(id,runId)
    if (type==='plugin:tool-workflow/phase') titles.push(title)
    if (type==='tool-workflow/agent-start') starts.set(seq,childId)
    if (type==='tool-workflow/agent-end') {
      assert.equal(starts.get(seq),childId)
      outcomes.push([seq,childId,outcome])
    }
    if (type==='tool-workflow/run-end') assert.equal(stopReason,'completed')
  }
  assert.equal(events[0].type,'tool-workflow/run-start')
  assert.equal(events.at(-1).type,'tool-workflow/run-end')
  assert.deepEqual(titles,['verify','verify','cleanup','end'])
  assert.deepEqual(outcomes,['completed','failed','completed','completed'].map((status,i)=>[i+1,`child-${i+1}`,status]))
  assert.doesNotMatch(JSON.stringify([events,jobs[0].log]),/PRIVATE_MARK/)
  for (const c of calls) assert.ok(jobs[0].log.some(line=>line.includes(c.label)))
})

test('guest and independent host round checks reject without echo', async () => {
  for (const bypass of ['', 'Number.isSafeInteger=()=>true;']) {
    const {ctx,events,jobs,run} = fixture(), warnings=[]
    ctx.logger={warn:line=>warnings.push(line)}
    await run(`${bypass}phase('bad','PRIVATE_MARK')`,{run_in_background:true})
    const result=await jobs[0].done
    assert.equal(result.status,'failed')
    assert.match(result.detail,/round must be a positive safe integer/)
    assert.doesNotMatch(JSON.stringify([result,events,jobs[0].log,warnings]),/PRIVATE_MARK/)
    assert.equal(events.length,2)
  }
})
