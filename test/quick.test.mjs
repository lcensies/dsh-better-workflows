import test from 'node:test'
import assert from 'node:assert/strict'
import { parseSteps } from '../engine/quick.mjs'
import { existsSync, mkdtempSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Context } from '@deepseek-ai/cordis'
import * as plugin from '../plugin.mjs'
import { dispatch } from '../index.mjs'
import { transaction } from '../engine/checkpoint.mjs'

const script = `const spec = await step('spec', () => agent('Изучи требования'));
const code = await step('implement', () => agent('Реализуй', {input: spec}));
await step('review', () => agent('Проверь реализацию', {input: code})); return code`
const one = `const $x_1 = await step("a",()=>agent('prompt',{input:args})) return $x_1;`
const renamed = script.replaceAll('spec =', '$x_1 =').replace('input: spec', 'input: $x_1').replaceAll("'", '"').replaceAll(';', '')
const invalid = [script + '; f()', script.replace('agent', 'send'), script.replace('step', 'stepX'),
  script.replace('input:', 'model:'), script.replace('input: spec', 'input: code'), script.replace('const code', 'const spec'),
  script.replace('review', '\\u0073pec'), one.replace('prompt', 'a\nb'), one.replace('prompt', '\\q'),
  one.replace('prompt', '\t'), one.replace('const ', 'const'), one.replace('return ', 'return'),
  ...['π','args','step','agent','input','await','eval','arguments','yield','let','null','1x','x.1','xπ'].map(x => one.replaceAll('$x_1', x)),
  ...['$X_1','missing','step','π','spec.foo'].flatMap(x => [one.replace('return $x_1', `return ${x}`), script.replace('input: spec', `input: ${x}`)])]

test('bounded whole tokens, exact literals and positional references', () => {
  const parsed = parseSteps(script, 3)
  assert.deepEqual(parsed, parseSteps(renamed, 3))
  assert.deepEqual(parsed.stages.map(s => s.input), [null, 0, 1])
  assert.equal(parsed.selected, 1)
  assert.equal(parseSteps(one, 1).stages[0].input, 'args')
  assert.equal(parseSteps(one.replace('prompt', String.raw`a\'"\u0062\\n`), 1).stages[0].prompt, `a'"b\\n`)
  for (const limit of [undefined, 0, 2, 1.5, 2 ** 53]) assert.throws(() => parseSteps(script, limit))
  for (const bad of invalid) assert.throws(() => parseSteps(bad, 3), bad)
})

const meta = { name: 'implement', durable: true }
const request = { script, meta }
const success = value => ({ stopReason: 'completed', output: [{ type: 'text', text: JSON.stringify(value) }] })
async function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'quick-test-'))
  const scope = { session: 'parent', workspace: dir }
  const f = { dir, scope, calls: [], denied: new Set(), records: new Map(), cap: 1, protected: true,
    response: (role, payload) => success(role === 'validate' ? { pass: true } : { text: payload.task }),
    quick: { maxStages: 3, criteria: 'accurate v1', classify: () => true, approve: () => true, release: () => true,
      saved: { lookup: call => f.records.get(call.callId) ?? null,
        retain(record) { f.records.set(record.call.callId, record); return true } } } }
  const delivered = new Set()
  f.host = { file: join(dir, 'profile.db'), profile: 'private', initialize: true,
    savedFresh({ callId }) {
      if (delivered.has(callId)) return false
      delivered.add(callId); return true
    },
    protectedState: () => f.protected, required: () => [['model', 1]], canonical: x => x, limit: () => 1,
    retention: () => f.retention ?? 'suppressed',
    authorize(origin, action, { q, data }) {
      return q.scope.session === scope.session && [dir, f.other].includes(q.scope.workspace) && !f.denied.has(action) &&
        (action !== 'disclose' || !f.private || data.stage !== 1)
    } }
  f.boot = async () => {
    await f.ctx?.fiber.dispose()
    const ctx = f.ctx = new Context()
    for (const name of ['session-data-persisted','session-projection','system-prompt','tools','tool-registry-native','jobs-local','tool-jobs']) {
      const mod = await import(`@deepseek-ai/dsh-${name}`)
      await ctx.plugin(mod.default ?? mod)
    }
    const agent = { id: scope.session, ctx, inbox: { nextStep: [] }, session: { id: scope.session, header: {}, append() {} } }
    ctx.provide('agents', new Map([[agent.id, agent]]))
    ctx.provide('workingDirectory', { get: () => f.cwd ?? dir, ensure: async () => f.cwd ?? dir })
    ctx.provide('sandboxPolicy', { resolve: () => ({ mode: 'read-only' }) })
    ctx.provide('subagents', { getProvider: () => ({ inheritsParentContext: false }),
      capacityOf: () => ({ running: 1 - f.cap, limit: 1 }), startActivation(spec) {
        const role = spec.label.split(' ')[1], payload = JSON.parse(spec.prompt[0].text.split('\n')[1])
        f.calls.push({ role, payload, spec })
        return { childId: crypto.randomUUID(), result: Promise.resolve(f.response(role, payload, spec)), dispose() {} }
      } })
    const api = plugin.trustedWorkflows(ctx, { ...f.host, quick: f.quick })
    await ctx.plugin(plugin, { globalDir: dir })
    f.host.initialize = false
    f.operator = q => api.operator({ scope, ...q })
    f.tool = name => ctx.tools.get(name, agent)
    f.exec = (input = request, callId = 'call', name = 'workflow', signal = t.signal) => f.tool(name).execute(input, { agent, signal, callId })
    f.call = (input = request, callId = 'call', name = 'workflow') => dispatch(ctx, agent, t.signal, name, input, callId)
    f.control = (op, r, extra) => f.exec({ op, runId: r.runId, ...extra }, 'control', 'durable_workflow')
  }
  t.after(() => f.ctx.fiber.dispose())
  await f.boot()
  return f
}

test('native Cordis launch: only accepted text crosses stages and earlier return waits for review', async t => {
  const f = await fixture(t)
  for (const name of ['workflow', 'run_workflow']) assert.match(f.tool(name).description,
    /Even rejected calls may be retained by the parent: use only transcript-safe scripts, metadata including keys, and arguments/)
  const reply = await f.call()
  assert.equal(reply.result, 'Реализуй')
  assert.deepEqual(f.calls.map(x => x.role), ['produce','validate','produce','validate','produce','validate'])
  assert.deepEqual(f.calls.filter(x => x.role === 'produce').map(x => x.payload.inputs), [[], ['Изучи требования'], ['Реализуй']])
  assert.equal(f.calls[5].payload.candidate.text, 'Проверь реализацию')
  assert.equal((await f.call({ op: 'result', runId: reply.runId }, 'get', 'durable_workflow')).result, reply.result)
})

test('restart after A: duplicate is passive; only one resume owns B; no raw history', async t => {
  const f = await fixture(t), answer = f.response
  f.response = (...args) => { if (f.calls.length === 2) f.cap = 0; return answer(...args) }
  const a = await f.exec()
  assert.equal(a.result.issue, 'capacity'); assert.equal(a.result.stage, 1)
  await f.boot(); f.cap = 1
  assert.deepEqual(await f.exec(), a)
  await assert.rejects(f.exec({ ...request, args: { x: 1 } }), /conflict/)
  f.denied.add('activate')
  assert.equal((await f.control('resume', a)).issue, 'authority required')
  f.denied.clear(); f.retention = 'unsafe'
  await f.control('resume', a)
  assert.equal(f.calls.length, 2)
  f.retention = 'protected'
  await Promise.all([f.control('resume', a), f.control('resume', a), f.exec()])
  assert.equal(f.calls.length, 6); assert.deepEqual(f.calls[2].payload.inputs, ['Изучи требования'])
  const h = await f.control('history', a)
  assert.equal(h.history.length, 6); assert.doesNotMatch(JSON.stringify(h), /Изучи|Реализуй/)
  f.protected = false
  await assert.rejects(f.exec()); assert.ok((await f.control('result', a)).error)
  f.protected = true
  f.denied.add('read')
  for (const op of ['history','status','resume','result']) assert.deepEqual(await f.control(op, a), { error: 'denied' })
  await assert.rejects(f.exec({ ...request, args: { changed: true } }), /denied/)
  assert.equal(f.calls.length, 6)
})

test('only foreground owner abort cancels; cancellation persists', async t => {
  const f = await fixture(t), owner = new AbortController(), duplicate = new AbortController()
  const block = Promise.withResolvers()
  f.response = () => block.promise
  const first = f.exec(request, 'call', 'workflow', owner.signal)
  const a = await f.exec(request, 'call', 'workflow', duplicate.signal)
  duplicate.abort(); assert.equal(f.calls[0].spec.signal.aborted, false)
  owner.abort(); assert.ok(f.calls[0].spec.signal.aborted)
  block.resolve(success({ text: 'late' })); await first
  await f.boot()
  assert.equal((await f.control('resume', a)).status, 'cancelled')
  assert.equal(f.calls.length, 1)
})

function save(f, metadata, source = script) {
  const folder = join(f.dir, meta.name)
  mkdirSync(folder, { recursive: true })
  writeFileSync(join(folder, 'workflow.json'), JSON.stringify(metadata))
  writeFileSync(join(folder, 'script.js'), source)
}
const savedCall = (f, id, args = {}) => f.call({ name: meta.name, ...args }, id, 'run_workflow')

test('invalid and unclassified calls never reach storage, jobs or children', async t => {
  const f = await fixture(t)
  for (const bad of invalid) await assert.rejects(f.exec({ script: bad, meta }))
  for (const args of [null, [], 1, 'x', { n: 1.5 }]) await assert.rejects(f.exec({ ...request, args }))
  await assert.rejects(f.exec({ ...request, run_in_background: true }))
  for (const fields of [{ durable: false }, { durable: 'true' }, { durable: null }, { phases: [] }, { unknown: true }, { description: '' }, { whenToUse: 1 }]) {
    const bad = { ...meta, ...fields }
    await assert.rejects(f.exec({ meta: bad, script }))
    save(f, bad); await assert.rejects(savedCall(f, crypto.randomUUID()))
  }
  f.quick.classify = () => false
  const unsafe = { ...meta, description: 'unclassified-marker', whenToUse: 'usage-marker' }
  save(f, unsafe)
  assert.doesNotMatch(f.tool('run_workflow').presentCall({ name: unsafe.description }).title, /unclassified-marker/)
  for (const p of [f.exec({ script, meta: unsafe }), savedCall(f, 'unsafe')]) await assert.rejects(p, e => !e.message.includes('unclassified-marker'))
  assert.doesNotMatch(JSON.stringify(await f.call({}, 'list', 'list_workflows')), /unclassified-marker|usage-marker/)
  const section = (await f.ctx.systemPrompt.assemble()).sections.find(s => s.name === 'tool:run_workflow')
  assert.doesNotMatch(section.text, /unclassified-marker|usage-marker/)
  writeFileSync(join(f.dir, meta.name, 'workflow.json'), '{"durable":true,"description":unclassified-marker}')
  assert.doesNotMatch(JSON.stringify(await f.call({}, 'broken-list', 'list_workflows')), /unclassifi/)
  assert.doesNotMatch((await f.ctx.systemPrompt.assemble()).sections.find(s => s.name === 'tool:run_workflow').text, /unclassifi/)
  await assert.rejects(savedCall(f, 'malformed'), e => e.message.includes('invalid workflow metadata') && !e.message.includes('unclassifi'))
  assert.equal(f.records.size, 0)
  f.quick.classify = () => true
  for (const limit of [undefined, 0, 2, 1.5, 2 ** 53]) {
    f.quick.maxStages = limit
    await assert.rejects(f.exec())
  }
  assert.equal(existsSync(f.host.file), false); assert.equal(f.calls.length, 0)
  const plain = { name: meta.name }
  save(f, plain, 'return 7')
  await assert.rejects(savedCall(f, 'plain'), /description/)
  await assert.rejects(f.exec({ script: 'return 7', meta: plain }), /description/)
  assert.equal((await f.call({ script: 'return 7', meta: { ...plain, description: 'JS' } })).result, 7)
})

test('late args handoff must fit the attempt before starting the first step', async t => {
  const f = await fixture(t)
  const source = script.replace('input: spec', 'input: args')
  const nested = n => Array.from({ length: n }).reduce(v => ({ x: v }), 1)
  await assert.rejects(f.exec({ script: source, meta, args: nested(94) }))
  assert.equal(f.calls.length, 0); assert.equal(existsSync(f.host.file), false)
  assert.equal((await f.exec({ script: source, meta, args: nested(93) })).result, 'Реализуй')
})

test('saved host redelivery is passive and pinned before dispatch, even if the definition changes', async t => {
  const f = await fixture(t), answer = f.response
  const seen = []
  f.quick.classify = q => { seen.push(q.launch.meta); return true }
  f.quick.approve = ({ run }) => { assert.deepEqual(run.input, {}); return true }
  f.response = (...args) => { assert.ok(f.records.has('lost')); return answer(...args) }
  save(f, { ...meta, description: 'presentation', whenToUse: 'only' }, one)
  const original = await savedCall(f, 'lost')
  assert.equal(original.result, 'prompt'); assert.deepEqual(f.calls[0].payload.inputs, [{}])
  assert.equal(seen[0].whenToUse, 'only')
  await f.boot()
  save(f, { description: 'ordinary' }, 'return 99')
  assert.deepEqual(await savedCall(f, 'lost'), original)
  assert.deepEqual(await savedCall(f, 'lost', { args: {} }), original)
  assert.equal((await savedCall(f, 'fresh')).result, 99)
  save(f, { ...meta, invocation: 'other' }, one)
  assert.deepEqual(await savedCall(f, 'lost'), original)
  assert.deepEqual(await f.exec({ meta, script: one, args: {} }, 'lost'), original)
  assert.equal(f.calls.length, 2)
  const another = await savedCall(f, 'another', { args: {} })
  assert.notEqual(another.runId, original.runId)
  assert.deepEqual(await savedCall(f, 'another'), another)
  assert.deepEqual(await savedCall(f, 'same-key'), another)
  assert.deepEqual(await savedCall(f, 'same-key'), another)
  assert.equal(f.calls.length, 4)
  f.ctx.on('tools/pre-execute', async (exec, next) => exec.name === 'workflow' ? { kind: 'deny', reason: 'workflow blocked' } : next())
  await assert.rejects(savedCall(f, 'lost'), /workflow blocked/)
  await f.boot()
  let nested = 0
  f.ctx.on('tools/pre-execute', async (exec, next) => {
    if (exec.name === 'workflow') nested++
    return next()
  })
  const old = f.records.get('lost')
  for (const broken of [undefined, {}, { ...old, call: { ...old.call, scope: {} } },
    { ...old, input: { ...old.input, script } }, { ...old, input: { ...old.input, script: one + ' ' } },
    { ...old, input: f.records.get('another').input }]) {
    f.quick.saved.lookup = () => broken
    await assert.rejects(savedCall(f, 'lost'))
  }
  assert.equal(nested, 0)
  assert.equal(f.calls.length, 4)
})

test('lost record, adapter or quick policy cannot redirect a saved retry', async t => {
  const f = await fixture(t), policy = f.quick, adapter = policy.saved
  save(f, meta, one)
  await savedCall(f, 'lost')
  const original = f.records.get('lost')
  for (const lose of [() => f.records.clear(), () => delete f.quick.saved, () => { f.quick = undefined }]) {
    f.records.set('lost', original); policy.saved = adapter; f.quick = policy
    lose(); await f.boot()
    save(f, { description: 'ordinary' }, 'return 99')
    await assert.rejects(savedCall(f, 'lost'), /forwarding denied/)
    const fresh = crypto.randomUUID()
    assert.equal((await savedCall(f, fresh)).result, 99)
    await assert.rejects(savedCall(f, fresh), /forwarding denied/)
    save(f, { ...meta, invocation: 'other' }, one)
    if (!f.quick?.saved) await assert.rejects(savedCall(f, crypto.randomUUID()), /forwarding denied/)
    await assert.rejects(savedCall(f, 'lost'), /forwarding denied/)
    assert.equal(f.calls.length, 2)
  }
})

test('workspace drift before saved dispatch or during final validation denies delivery', async t => {
  const f = await fixture(t), answer = f.response
  f.other = mkdtempSync(join(tmpdir(), 'other-'))
  save(f, meta, one)
  f.ctx.on('tools/pre-execute', async (exec, next) => {
    if (exec.name === 'workflow') f.cwd = f.other
    return next()
  })
  await assert.rejects(savedCall(f, 'switch'), /denied/)
  assert.equal(f.calls.length, 0); assert.equal(existsSync(f.host.file), false)
  f.cwd = f.dir
  f.response = (role, payload) => {
    if (role === 'validate') f.cwd = f.other
    return answer(role, payload)
  }
  await assert.rejects(f.exec({ meta, script: one }), /denied/)
  f.cwd = f.dir
  assert.equal((await f.exec({ meta, script: one })).result, 'prompt')
  await f.boot()
  await assert.rejects(savedCall(f, 'switch'), /denied/)
  assert.equal(f.calls.length, 2)
})

test('closed text contract and mandatory independent review verdict', async t => {
  const f = await fixture(t)
  for (const bad of [success(null), success('bare'), success({}), success({ text: 0 }), success({ text: 'extra', x: 1 }),
    { stopReason: 'completed', output: [{ type: 'text', text: 'bare' }] }, { ...success({ text: 'failed' }), stopReason: 'error' }]) {
    f.response = () => bad
    const before = f.calls.length
    assert.equal((await f.exec(request, crypto.randomUUID())).result.issue, 'invalid stage output')
    assert.equal(f.calls.length, before + 1)
  }
  for (const [verdict, expected] of [[{ pass: true }, 'code'], [{ pass: false }, 'rejected'], [null, 'validator error']]) {
    f.response = (role, payload) => success(role === 'produce' ? { text: payload.task.startsWith('Проверь') ? 'defects found' : 'code' }
      : payload.candidate.text === 'defects found' ? verdict : { pass: true })
    const { result } = await f.exec(request, crypto.randomUUID())
    assert.equal(result.issue ?? result, expected)
  }
})

const keyed = invocation => ({ script, meta: { ...meta, invocation } })
const ordinary = { ref: 'ordinary', input: { type: 'object' }, stages: [{ prompt: 'ordinary', fields: [], criteria: 'ok',
  output: { type: 'object' }, limits: { produce: 1, validate: 1, send: 1 } }] }

test('lost launch: host, key and ordinary namespaces; exact durable keys', async t => {
  const f = await fixture(t), max = '😃'.repeat(2048)
  for (const k of [null, '', 0, false, max + 'x']) {
    await assert.rejects(f.exec(keyed(k))); await assert.rejects(f.exec(request, k))
  }
  assert.equal(existsSync(f.host.file), false)
  f.cap = 0
  const first = await f.exec(), second = await f.exec(keyed('call'))
  assert.ok((await f.operator({ op: 'approve', plan: ordinary, ref: ordinary.ref })).approved)
  const third = await f.operator({ op: 'start', invocation: 'call', ref: ordinary.ref, input: {} })
  const ids = new Set([first.runId, second.runId, third.runId])
  for (const k of [' ', ' call', 'call ', max]) ids.add((await f.exec(keyed(k))).runId)
  assert.equal(ids.size, 7)
  await f.boot(); f.cap = 1
  assert.deepEqual(await f.exec(), first); assert.deepEqual(await f.exec(keyed('call'), 'different'), second)
  assert.deepEqual(await f.control('result', first), first)
  assert.ok((await f.control('result', first, { run_in_background: true })).error)
  assert.equal(f.calls.length, 0)
  await f.control('resume', first); await f.boot()
  assert.equal((await f.control('result', first)).result, 'Реализуй')
  assert.equal(f.calls.length, 6)
  const history = await f.control('history', first)
  const replay = await f.control('replay', first, { invocation: 'branch', attempt: history.history[2].id })
  assert.equal(replay.status, 'completed'); assert.ok((await f.control('result', replay)).error)
  assert.equal((await f.exec()).result, 'Реализуй'); assert.equal(f.calls.length, 8)
})

test('release rechecks upstream rights; exact text is not a control object', async t => {
  const f = await fixture(t)
  const render = (v, name = 'workflow') => f.tool(name).output.render({}, v)[0].text
  for (const text of ['', '{"status":"pending"}', '{"status":"completed","withheld":true}', 'paraphrase']) {
    const id = crypto.randomUUID()
    f.response = (role, payload) => success(role === 'validate' ? { pass: true } : { text: payload.task === 'Реализуй' ? text : 'private source' })
    f.private = text === 'paraphrase'
    const first = await f.exec(request, id)
    if (f.private) assert.equal(first.result.withheld, true)
    else { assert.equal(first.result, text); assert.match(render(first), /released text/) }
    const count = f.calls.length
    f.private = true
    for (const v of [await f.exec(request, id), await f.control('result', first)]) {
      assert.deepEqual(v.result, { runId: first.runId, status: 'completed', withheld: true })
      assert.match(render(v), /control:/); assert.doesNotMatch(render(v), /private source|paraphrase/)
    }
    f.private = false; f.quick.release = () => false
    assert.equal((await f.control('result', first)).result.withheld, true)
    f.quick.release = ({ request }) => request.text === text && request.destination === 'tool/transcript'
    for (const [name, v] of [['workflow', await f.exec(request, id)], ['durable_workflow', await f.control('result', first)]]) {
      assert.equal(v.result, text); assert.ok(render(v, name).endsWith(`released text: ${JSON.stringify(text)}`))
    }
    f.quick.release = () => true
    assert.equal(f.calls.length, count)
  }
  f.cap = 0
  const pending = await f.exec()
  assert.equal(pending.result.status, 'pending'); assert.match(render(pending), /control:/)
})

test('private plan survives reload, never grants ordinary execution or ungated replay and validation', async t => {
  const f = await fixture(t), policy = f.quick
  assert.ok((await f.operator({ op: 'approve', plan: ordinary, ref: ordinary.ref })).approved)
  policy.approve = ({ role }) => role !== 'validate'
  const a = await f.exec()
  assert.equal(f.calls.length, 1)
  const ref = transaction(f.host, s => s.runs[0].plan.ref)
  const db = new DatabaseSync(f.host.file)
  const snapshot = () => db.prepare('select body from checkpoint').get().body
  const before = snapshot()
  assert.equal(db.prepare('pragma user_version').get().user_version, 2)
  db.exec('pragma user_version=1')
  assert.equal((await f.control('resume', a)).error, 'incompatible state')
  assert.equal(snapshot(), before); db.exec('pragma user_version=2'); db.close()
  f.quick = undefined; await f.boot()
  await assert.rejects(f.exec())
  assert.ok((await f.operator({ op: 'start', invocation: 'other', ref, input: { x: 1 } })).error)
  assert.ok((await f.operator({ op: 'configure', name: 'goal', ref, source: 's', budget: 1, input: {} })).error)
  const h = await f.control('history', a)
  const branch = await f.control('replay', a, { attempt: h.history[0].id, invocation: 'retry' })
  for (const r of [a, branch]) assert.equal((await f.control('resume', r)).issue, 'authority required')
  assert.equal(f.calls.length, 1)
  assert.equal((await f.operator({ op: 'start', invocation: 'ordinary', ref: ordinary.ref, input: {} })).status, 'completed')
  f.quick = policy; policy.approve = () => true; await f.boot()
  assert.equal((await f.control('resume', a)).status, 'completed')
  assert.equal(f.calls[3].role, 'validate')
})

test('v1 binding lookup precedes v2 defaults, but activation requires current permission', async t => {
  const f = await fixture(t)
  f.cap = 0
  const launches = [request, keyed('key')].map(q => ({ ...q, args: { a: 1, b: [2] } }))
  const old = await Promise.all(launches.map(q => f.exec(q)))
  f.quick.criteria = 'v2'; f.quick.maxStages = 1
  f.quick.approve = ({ run }) => run.plan.stages[0].criteria === 'v2'
  await f.boot(); f.cap = 1
  for (const [i, q] of launches.entries()) {
    assert.deepEqual(await f.exec({ script: renamed, meta: { ...q.meta, description: 'other', whenToUse: 'today' }, args: { b: [2], a: 1 } }), old[i])
    for (const diff of [{ args: {} }, { meta: { ...q.meta, name: 'changed' } }, ...[script.replace('review', 'check'),
      script.replace('Реализуй', 'other'), script.replace('input: code', 'input: spec'), script.replace('return code', 'return spec')].map(script => ({ script }))]) {
      await assert.rejects(f.exec({ ...q, ...diff }), /conflict/)
    }
    await assert.rejects(f.exec({ ...q, script: script.replace('return code', 'return π') }), /denied/)
    assert.equal((await f.control('resume', old[i])).issue, 'authority required')
  }
  await assert.rejects(f.exec(request, 'new'))
  assert.equal(f.calls.length, 0)
  assert.equal((await f.exec({ meta, script: one }, 'new')).result, 'prompt')
  assert.equal(f.calls[1].payload.criteria, 'v2')
  f.quick.approve = () => true
  assert.equal((await f.control('resume', old[0])).status, 'completed')
  assert.equal(f.calls[3].payload.criteria, 'accurate v1')
})
