import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, renameSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { apply, trustedWorkflows } from '../plugin.mjs'
import { digest, transaction } from '../engine/checkpoint.mjs'

const schema = { type: 'object', properties: { n: { type: 'integer' } }, required: ['n'] }
const stage = { prompt: 'produce', criteria: 'check n independently', fields: [['input','n']], output: schema,
  safe: true, limits: { produce: 2, validate: 2, send: 2 } }
const next = { ...stage, fields: [['outputs','0','n']] }
const wait = { ...stage, wait: { source: 'bridge', correlation: 'c', schema }, fields: [['event','n']] }
const publish = { ...stage, effect: { operation: 'PR', target: 'project', key: 'publish' } }
const start = { op: 'start', invocation: 'one', ref: 'v1', input: { n: 1 } }
const status = r => ({ op: 'status', runId: r.runId })
const cmd = (r, op, extra = {}) => ({ op, runId: r.runId, generation: r.generation, revision: r.revision, ...extra })
const delivery = r => cmd(r, 'deliver', { source: 'bridge', correlation: 'c', index: 0, delivery: 'd', payload: { n: 9 } })
const result = value => ({ stopReason: 'completed', output: [{ type: 'text', text: JSON.stringify(value) }] })
const ok = { n: 2 }, pass = { pass: true }
async function fixture(stages = [stage]) {
  const dir = mkdtempSync(join(tmpdir(), 'durable-test-'))
  const scope = { session: 'parent', workspace: join(dir, 'workspace') }
  const parent = { id: scope.session, session: { id: scope.session } }
  const tools = new Map(), calls = [], sends = [], jobs = []
  const f = { scope, parent, tools, calls, sends, jobs, deny: new Set(), now: 0, cap: 2,
    plan: { ref: 'v1', input: schema, stages }, answer: role => result(role === 'validate' ? pass : ok) }
  const ctx = f.ctx = { provide(k, v) { this[k] = v }, inject(names, fn) { if (names[0] === 'workflowAuthority') fn(this) },
    effect(init) { f.unload = init() },
    tools: { register: t => tools.set(t.name, t) }, systemPrompt: { section() {} }, agents: { get: () => f.parent },
    workingDirectory: { get: () => scope.workspace }, jobs: { start(spec) { jobs.push(spec.run({})); return 'job' } },
    subagents: { getProvider: () => ({ inheritsParentContext: false }), capacityOf: () => ({ running: f.running ?? 0, limit: f.cap }),
      startActivation(spec) {
        const [, role, childId] = spec.label.split(' ')
        calls.push({ spec, role, childId })
        const handle = { childId, result: Promise.resolve(f.answer(role, spec)), dispose: f.dispose ?? (async () => {}) }
        return f.startup ? f.startup.then(() => handle) : handle
      } } }
  f.host = { file: join(dir, 'private.db'), profile: 'profile', initialize: true, protectedState: () => !f.unsafe,
    now: () => f.now, cost: () => f.cost, retention: () => f.retention ?? 'protected',
    canonical: k => k.toLowerCase(), required: () => f.required ?? [], limit: () => f.limit ?? 1,
    authorize(origin, action, { q, data }) {
      if (f.deny.has(action) || q.scope.session !== scope.session || q.scope.workspace !== scope.workspace) return false
      if (origin === 'agent' && !['read','activate','start','status','resume','stop','history'].includes(action)) return false
      if (['observe','deliver'].includes(action) && q.source !== 'bridge') return false
      if (action === 'export') return f.grant?.(data) === true
      return true
    },
    send(msg) { sends.push(msg); return f.send?.(msg) }, inventory: () => f.inventory }
  f.reopen = () => {
    const api = trustedWorkflows(ctx, f.host)
    apply(ctx, { globalDir: dir, workflowTool: 'workflow' })
    f.call = (q, signal) => api.operator({ scope, ...q }, signal)
    f.bridge = q => api.bridge({ scope, ...q })
    f.tool = (q, signal = new AbortController().signal) => tools.get('durable_workflow').execute(q, { agent: parent, signal, callId: 'call' })
  }
  f.reopen()
  assert.deepEqual(await f.call({ op: 'approve', ref: 'v1', plan: f.plan }), { approved: true })
  return f
}

test('lost starts, changed identity, revoked reads, concurrent resumes and isolated middle replay', async () => {
  const f = await fixture([stage, next, { ...next, fields: [['outputs','1','n']] }])
  const q = { ...start, single: true, input: { n: 1, b: true } }
  const a = await f.call(q)
  assert.equal(a.stage, 1)
  f.reopen()
  f.deny.add('read')
  for (const request of [q, cmd(a, 'history')]) assert.equal((await f.call(request)).error, 'denied')
  f.deny.clear()
  assert.deepEqual(await f.call({ ...q, input: { b: true, n: 1 } }), a)
  for (const change of [{ ref: 'v2' }, { input: { n: 2 } }]) assert.match((await f.call({ ...q, ...change })).error, /conflict/)
  const resume = cmd(a, 'resume', { single: true })
  await Promise.all([f.call(resume), f.call(resume)])
  assert.equal(f.calls.length, 4)
  assert.match(f.calls[2].spec.prompt[0].text, /"inputs":\[2\]/)
  const history = await f.call(cmd(a, 'history'))
  const replay = cmd(a, 'replay', { invocation: 'branch', attempt: history.history[2].id })
  f.answer = role => result(role === 'validate' ? pass : { n: 77 })
  const b = await f.call(replay)
  assert.equal(b.status, 'completed')
  assert.deepEqual(await f.call(replay), b)
  assert.ok((await f.call({ ...replay, attempt: history.history[0].id })).error)
  assert.deepEqual(await f.call(cmd(a, 'history')), history)
  assert.equal((await f.call(resume)).status, 'completed')
  assert.equal(f.calls.length, 8)
  assert.match(f.calls[6].spec.prompt[0].text, /"inputs":\[2\]/)
})

test('failed, malformed and null outputs, masked history and explicit validator retry', async () => {
  for (const bad of [result(null), result({}), { stopReason: 'error', error: 'password=raw' }, { stopReason: 'completed', output: [{ type: 'text', text: 'raw' }] }]) {
    const f = await fixture([stage, next])
    f.answer = () => bad
    const r = await f.call(start)
    assert.equal(r.issue, 'invalid stage output')
    assert.equal(f.calls.length, 1)
    f.reopen()
    f.cost = { value: 0, unit: 'USD' }
    f.answer = role => result(role === 'validate' ? null : { ...ok, nested: { token: 'raw' } })
    const pending = await f.call(cmd(r, 'resume'))
    assert.equal(pending.issue, 'validator error')
    const h = await f.call(cmd(r, 'history'))
    assert.doesNotMatch(JSON.stringify(h), /raw/)
    assert.equal(h.history[0].cost, 'unknown')
    assert.deepEqual(h.history[1].cost, { value: '0', unit: 'USD' })
    f.answer = () => result({ pass: false })
    assert.equal((await f.call(cmd(pending, 'retry', { attempt: h.history.at(-1).id }))).issue, 'rejected')
    await f.call(cmd(r, 'resume'))
    assert.equal(f.calls.length, 4)
  }
})

const ack = msg => ({ ...msg, receipt: { number: 42 }, result: ok })
test('lost PR acknowledgement, exact reconciliation, no speculative replay or publication', async () => {
  const f = await fixture([publish, next])
  f.grant = () => true
  f.send = msg => ({ ...ack(msg), send: 'child receipt' })
  const a = await f.call(start)
  assert.equal(a.issue, 'uncertain send')
  f.reopen()
  await Promise.all([f.call(start), f.call(cmd(a, 'resume'))])
  const replay = cmd(a, 'replay', { invocation: 'replay', attempt: f.sends[0].send })
  assert.equal((await f.call(replay)).error, 'unsafe replay')
  const held = await f.call(cmd(a, 'take'))
  assert.ok((await f.call(cmd(held, 'submit', { value: ok }))).error)
  const back = await f.call(cmd(held, 'return'))
  for (const q of [cmd(a, 'reconcile', ack(f.sends[0])), cmd(back, 'reconcile', f.sends[0]),
    cmd(back, 'reconcile', { ...ack(f.sends[0]), request: {} })]) assert.ok((await f.call(q)).error)
  assert.equal(f.calls.length, 0)
  await f.call(cmd(back, 'reconcile', ack(f.sends[0])))
  f.reopen()
  assert.equal((await f.call(replay)).status, 'completed')
  assert.equal((await f.call(cmd(back, 'resume'))).status, 'completed')
  assert.equal(f.sends.length, 1)
})

test('non-delivery is scoped to one send and never bypasses exhaustion', async () => {
  const f = await fixture([publish])
  f.grant = () => true
  let r = await f.call(start)
  const proof = i => ({ ...f.sends[i], excluded: true, impossible: true })
  for (let i = 0; i < 2; i++) {
    if (i) assert.ok((await f.call(cmd(r, 'reconcile', proof(0)))).error)
    r = await f.call(cmd(r, 'reconcile', proof(i)))
    f.reopen()
    assert.ok((await f.call(cmd(r, 'replay', { invocation: 'branch', attempt: f.sends[i].send }))).error)
    r = await f.call(cmd(r, 'resume'))
  }
  assert.equal(r.issue, 'attempt limit')
  assert.equal(f.sends.length, 2)
})

test('bridge first valid delivery wins under hold; retirement, stale controls and exact retries', async () => {
  const f = await fixture([wait, wait])
  const r = await f.call(start)
  const q = delivery(r)
  const held = await f.call(cmd(r, 'take'))
  for (const change of [{ source: 'other' }, { index: 1 }, { correlation: 'other' }, { payload: {} }, { scope: { ...f.scope, session: 'other' } }])
    assert.ok((await f.bridge({ ...q, ...change })).error)
  const winners = await Promise.all([f.bridge(q), f.bridge({ ...q, delivery: 'second' })])
  assert.equal(winners.filter(x => x.recorded).length, 1)
  f.reopen()
  assert.deepEqual(await f.bridge(q), { recorded: true })
  assert.ok((await f.bridge({ ...q, payload: ok })).error)
  assert.equal((await f.call(cmd(r, 'resume'))).status, 'held')
  const returned = await f.call(cmd(held, 'return'))
  const again = await f.call(cmd(returned, 'take'))
  for (const stale of [cmd(r, 'take'), cmd(held, 'return'), cmd(held, 'submit', { value: ok })]) assert.ok((await f.call(stale)).error)
  assert.ok((await f.call(cmd(again, 'submit', { value: {} }))).error)
  f.answer = () => result({ pass: false })
  const rejected = await f.call(cmd(again, 'submit', { value: ok }))
  assert.equal(rejected.status, 'held')
  f.reopen()
  await f.call(cmd(rejected, 'return'))
  f.answer = role => result(role === 'validate' ? pass : { n: 3 })
  const second = await f.call(cmd(r, 'resume'))
  assert.equal(second.stage, 1)
  assert.match(f.calls[1].spec.prompt[0].text, /"inputs":\[9\]/)
  assert.ok((await f.bridge({ ...q, index: 1 })).error)
  assert.ok((await f.bridge({ ...q, delivery: 'late' })).error)
  assert.ok((await f.bridge({ ...q, index: 1, delivery: 'next' })).recorded)
  assert.equal((await f.call(cmd(r, 'resume'))).status, 'completed')
  assert.ok((await f.bridge(q)).recorded)
  f.deny.add('deliver')
  assert.ok((await f.bridge(q)).error)
  assert.equal(f.calls.length, 5)
})

test('shared canonical limits, host cap, interrupted drain, foreground cancellation', async () => {
  const f = await fixture()
  f.required = [['CPU', 1]]
  const pending = Promise.withResolvers(), ac = new AbortController()
  f.answer = () => pending.promise
  const first = f.call(start, ac.signal)
  const dup = await f.call(start)
  const waiter = await f.call({ ...start, invocation: 'two' })
  assert.equal(waiter.issue, 'capacity')
  ac.abort()
  f.reopen()
  assert.equal((await f.call(status(dup))).status, 'cancelled')
  assert.equal((await f.call(cmd(waiter, 'resume'))).issue, 'capacity')
  pending.resolve(result(ok)); await first
  f.answer = role => result(role === 'validate' ? pass : ok)
  f.cap = 1; f.running = 1
  assert.equal((await f.call(cmd(waiter, 'resume'))).issue, 'capacity')
  f.running = 0
  assert.equal((await f.call(cmd(waiter, 'resume'))).status, 'completed')
  assert.equal(f.calls.length, 3)
  for (const claims of [[['cpu', 1], ['CPU', 1]], [['cpu', 2]], [['cpu', 0]]]) {
    const bad = await fixture([{ ...stage, claims: { produce: claims } }])
    assert.ok((await bad.call(start)).error)
    assert.equal(bad.calls.length, 0)
  }
})

test('fixed comparisons score negative evidence, deny incomplete, selected, conflicting or unreadable evidence', async () => {
  const f = await fixture()
  const plan = { ...f.plan, ref: 'v2', stages: [{ ...stage, prompt: 'improved' }] }
  await f.call({ op: 'approve', ref: plan.ref, plan })
  const cases = ['a','b'].map(id => ({ id, input: ok, expected: ok }))
  const trials = cases.flatMap(({ id }) => [f.plan, plan].map(p => ({ trial: id + p.ref, definition: digest(p),
    case: id, verified: true, input: ok, output: id === 'a' && p === f.plan ? { n: 1 } : ok })))
  const score = () => f.call({ op: 'compare', base: 'v1', candidate: 'v2', cohort: 'all', selected: ['a'] })
  f.inventory = { cases, trials, complete: true }
  assert.equal((await score()).recommend, 'v2')
  f.inventory.complete = false
  assert.equal((await score()).recommend, null)
  f.inventory.complete = true
  f.inventory.trials = [...trials, { ...trials[1] }]
  assert.equal((await score()).delta, 1)
  for (const change of [{ trial: 'other' }, { output: { n: 1 } }, { verified: false }]) {
    f.inventory.trials = [...trials, { ...trials[1], ...change }]
    for (let i = 0; i < 2; i++) {
      f.inventory.trials.reverse()
      const report = await score()
      assert.equal(report.total, 2); assert.equal(report.missing, 1); assert.equal(report.recommend, null)
    }
  }
  for (const change of [null, { definition: 'v2' }, { input: {} }, { error: true }, { output: {} }, { error: 0 }, { violation: 'true' }]) {
    f.inventory.trials = trials.slice(0, 3)
    if (change) f.inventory.trials.push({ ...trials[3], ...change })
    assert.equal((await score()).missing, 1)
  }
  const incomplete = { ...trials[0], violation: true }
  delete incomplete.output
  f.inventory.trials = [incomplete, ...trials.slice(1)]
  assert.equal((await score()).missing, 1); assert.equal((await score()).recommend, null)
  incomplete.output = {}
  assert.equal((await score()).recommend, 'v2')
  f.inventory.trials = [...trials.slice(0, 3), { ...trials[3], violation: true, output: {} }]
  const report = await score()
  assert.equal(report.regressions, 1); assert.equal(report.missing, 0); assert.equal(report.recommend, null)
  const cosmetic = { ...f.plan, ref: 'label', stages: [{ ...stage, label: 'new title', limits: { ...stage.limits, label: 'ignored' },
    output: { ...schema, title: 'renamed', properties: { n: { type: 'integer', description: 'number' } } } }] }
  await f.call({ op: 'approve', ref: cosmetic.ref, plan: cosmetic })
  f.inventory.trials = trials.map(t => t.definition === digest(plan) ? { ...t, definition: digest(cosmetic) } : t)
  const labels = await f.call({ op: 'compare', base: 'v1', candidate: cosmetic.ref, cohort: 'all' })
  assert.equal(labels.delta, 1); assert.equal(labels.recommend, null)
  f.deny.add('evidence')
  assert.deepEqual(await score(), { error: 'denied' })
  assert.equal(f.calls.length, 0)
})

async function objective(budget = 1, stages) {
  const f = await fixture(stages)
  const base = { name: 'goal', source: 'bridge' }
  const state = () => f.call({ ...base, op: 'objective' })
  const tick = async (revision, drift = true, change = {}) => {
    const { generation, sample } = await state()
    return f.bridge({ ...base, op: 'observe', revision, drift, generation, sample, ...change })
  }
  const admit = async revision => f.call({ ...base, op: 'admit', revision, generation: (await state()).generation })
  const toggle = async enabled => f.call({ ...base, op: 'toggle', enabled, generation: (await state()).generation })
  await f.call({ ...base, op: 'configure', budget, input: ok, ref: 'v1' })
  await tick(1)
  const first = await admit(1)
  assert.equal(first.spent, 1)
  return Object.assign(f, { state, tick, admit, toggle, first, resume: runId => f.call({ op: 'resume', runId }) })
}

test('post-drain drift after success, individual stop or failure; disable and exhaustion retain charges', async () => {
  for (const op of ['resume','stop','fail']) {
    const f = await objective(2)
    const r = await f.call({ op, generation: 1, runId: f.first.current })
    assert.equal(r.status, { resume: 'completed', stop: 'cancelled', fail: 'failed' }[op])
    assert.ok((await f.admit(1)).error)
    await f.toggle(false)
    assert.ok((await f.tick(2)).error)
    await f.toggle(true)
    await f.tick(2, true, { sample: f.first.sample })
    assert.ok((await f.admit(2)).error)
    await f.tick(3)
    assert.ok((await f.tick(2)).error)
    const second = await f.admit(3)
    assert.equal(second.spent, 2); assert.notEqual(second.current, r.runId)
    assert.equal((await f.resume(r.runId)).status, r.status)
    f.reopen()
    await f.resume(second.current)
    await f.tick(4)
    assert.equal((await f.admit(4)).error, 'exhausted')
  }
})

test('only undisputed unused convergence separates episodes, charged correction survives dispute once', async () => {
  for (const order of [true, false]) {
    const f = await objective()
    await f.resume(f.first.current)
    await f.tick(8, order); await f.tick(8, !order)
    await f.tick(9)
    assert.equal((await f.admit(9)).error, 'exhausted')
  }
  for (const charged of [true, false]) {
    const f = await objective()
    await f.resume(f.first.current)
    await f.tick(8, false); await f.tick(9); await f.tick(9)
    let c = charged && await f.admit(9)
    f.reopen()
    assert.ok((await f.tick(9, false)).error)
    if (charged) assert.equal((await f.resume(c.current)).status, 'pending')
    await f.tick(10)
    if (!charged) c = await f.admit(10)
    else {
      const blocked = await f.resume(c.current)
      assert.equal(f.calls.length, 2)
      const proof = cmd(blocked, 'exclude', { controller: null, excluded: true })
      assert.ok((await f.call(proof)).error)
      assert.ok(!(await f.call({ ...proof, notSubmitted: true })).error)
    }
    assert.equal(c.episode, 2); assert.equal(c.spent, 1)
    await Promise.all([f.resume(c.current), f.resume(c.current)])
    assert.equal(f.calls.length, 4)
    assert.equal((await f.state()).spent, 1)
  }
})

test('provision once independently of a refused first change; never replace lost state', async () => {
  const f = await fixture([publish])
  const host = { ...f.host, file: join(f.scope.workspace, '..', 'first.db') }
  assert.throws(() => transaction(host, () => { throw Error('refused') }), /refused/)
  assert.equal(transaction(host, s => s.runs.length), 0)
  f.grant = () => true; f.send = ack
  const r = await f.call(start)
  assert.equal(r.status, 'completed')
  assert.equal(f.host.file, join(f.scope.workspace, '..', 'private.db'))
  renameSync(f.host.file, f.host.file + '.backup')
  assert.equal((await f.call(start)).error, 'missing state')
  assert.equal(existsSync(f.host.file), false)
  assert.equal(f.sends.length, 1)
})

test('orphaned or mismatched correction fails closed on reopen', async () => {
  for (const corrupt of [s => s.objectives.pop(), s => { s.objectives[0].spent = 0 },
    s => { s.objectives[0].current = null }, s => { s.objectives[0].space = 'other' }]) {
    const f = await objective()
    transaction(f.host, corrupt); f.reopen()
    assert.equal((await f.resume(f.first.current)).error, 'incompatible state')
    assert.equal(f.calls.length, 0)
  }
})

test('unload drains the active attempt without scheduling a successor or cancelling the run', async () => {
  const f = await fixture()
  const gate = Promise.withResolvers()
  f.answer = () => gate.promise
  const active = f.call(start)
  f.unload(); gate.resolve(result(ok))
  assert.equal((await active).error, 'denied')
  assert.equal(f.calls.length, 1)
  f.reopen(); f.answer = () => result(pass)
  const r = await f.call(start)
  assert.equal(r.status, 'pending')
  assert.equal((await f.call(cmd(r, 'resume'))).status, 'completed')
})

test('model cannot approve, persisted state cannot be downgraded or read without protection', async () => {
  const f = await fixture([wait])
  const approve = { op: 'approve', ref: 'v1', plan: { ...f.plan, stages: [stage] } }
  await assert.rejects(async () => f.tool(approve), { code: 'INVALID_ARGS' })
  assert.ok((await f.call(approve)).error)
  const [a,b] = await Promise.all([f.call(start), f.call(start)])
  assert.equal(a.runId, b.runId)
  f.unsafe = true; f.reopen()
  assert.ok((await f.call(status(a))).error)
  f.unsafe = false
  const db = new DatabaseSync(f.host.file)
  const snapshot = () => db.prepare('select body from checkpoint').get().body
  const before = snapshot()
  db.exec('pragma user_version=9')
  assert.equal((await f.call(start)).error, 'incompatible state')
  assert.equal(snapshot(), before)
  db.exec('pragma user_version=1'); db.close()
  assert.equal((await f.call(start)).runId, a.runId)
  assert.notEqual((await f.call({ ...start, invocation: 'fresh' })).runId, a.runId)
  assert.ok((await f.call({ ...status(a), scope: { ...f.scope, workspace: 'other' } })).error)
})

test('private callback and child fields need exact resolved export, not proposal acceptance', async () => {
  const f = await fixture([{ ...wait, fields: [['event','body']] }, { ...publish, fields: [['outputs','0','derived']] }])
  let r = await f.call(start)
  const secret = 'raw-credential'
  for (const payload of [{ body: secret }, { ...ok, body: secret }]) {
    const response = await f.bridge({ ...delivery(r), payload })
    assert.doesNotMatch(JSON.stringify(response), /raw-credential/)
  }
  f.answer = role => result(role === 'validate' ? pass : { ...ok, derived: `prefix:${secret}` })
  f.parent = null
  assert.equal((await f.call(cmd(r, 'resume'))).issue, 'authority required')
  f.parent = { id: 'parent', session: { id: 'parent' } }
  for (const retention of ['unsafe', 'suppressed']) {
    f.retention = retention
    r = await f.call(cmd(r, 'resume'))
    assert.equal(r.issue, 'authority required')
    assert.equal(f.calls.length, retention === 'unsafe' ? 0 : 2)
  }
  assert.doesNotMatch(f.calls[0].spec.prompt[0].text, /"n":9/)
  f.grant = ({ request }) => request.target === 'elsewhere'
  await f.call(cmd(r, 'resume'))
  assert.equal(f.sends.length, 0)
  f.grant = ({ paths, request }) => paths[0].join('.') === 'outputs.0.derived' && request.target === 'project' && request.args[0] === `prefix:${secret}`
  f.send = ack
  assert.equal((await f.call(cmd(r, 'resume'))).status, 'completed')
  assert.equal(f.sends.length, 1)
  assert.doesNotMatch(JSON.stringify(await f.call(cmd(r, 'history'))), /raw-credential/)
  for (const bad of [{ ...start, input: { token: secret } }, { ...delivery(r), source: secret }])
    assert.doesNotMatch(JSON.stringify(await f.call(bad)), /raw-credential/)
})

test('lossy numbers fail before identity, delivery, budget, approval or arithmetic mutation', async () => {
  const f = await fixture([wait])
  const r = await f.call(start)
  const before = transaction(f.host, s => digest(s))
  for (const raw of ['9007199254740992','9007199254740993','0.5']) {
    const n = JSON.parse(raw)
    for (const request of [{ ...start, invocation: n }, { ...delivery(r), payload: { n } },
      { op: 'observe', revision: n }, { op: 'configure', budget: n },
      { op: 'approve', ref: 'v2', plan: { ...f.plan, ref: 'v2', stages: [{ ...stage, claims: { produce: [['cpu', n]] } }] } }])
      assert.ok((await f.call(request)).error)
  }
  assert.equal(transaction(f.host, s => digest(s)), before)
  transaction(f.host, s => { s.runs[0].generation = Number.MAX_SAFE_INTEGER })
  assert.ok((await f.call({ ...cmd(r, 'take'), generation: Number.MAX_SAFE_INTEGER })).error)
  assert.equal((await f.call(status(r))).status, 'pending')
  assert.equal(f.calls.length, 0)
})

test('old validator drain serializes identical evidence and preserves prior rejection', async () => {
  for (const stale of [true, false]) {
    const f = await fixture()
    const p = Promise.withResolvers()
    f.answer = role => role === 'produce' ? result(ok) : p.promise
    const running = f.call(start)
    await new Promise(resolve => setImmediate(resolve))
    const r = await f.call(start)
    const hold = await f.call(cmd(r, 'take'))
    const submit = cmd(hold, 'submit', { value: ok })
    const a = await f.call(submit)
    await f.call(submit)
    assert.equal(f.calls.length, 2)
    p.resolve(result({ pass: stale })); await running
    assert.equal((await f.call(submit)).status, 'held')
    assert.equal(f.calls.length, 2)
    f.answer = () => result(pass)
    const recovered = await f.call(cmd(a, 'retry', { attempt: r.reservation }))
    assert.equal(recovered.status, 'completed')
    assert.equal(f.calls.length, 3)
  }
  const f = await fixture()
  f.answer = role => result(role === 'produce' ? ok : { pass: false })
  const rejected = await f.call(start)
  const hold = await f.call(cmd(rejected, 'take'))
  const b = await f.call(cmd(hold, 'submit', { value: { n: 3 } }))
  assert.equal((await f.call(cmd(b, 'submit', { value: ok }))).error, 'rejected')
  assert.equal(f.calls.length, 3)
})

test('replacement B fences delayed A and callback does not change frozen held inputs', async () => {
  const f = await fixture([{ ...wait, fields: stage.fields }])
  const r = await f.call(start)
  const held = await f.call(cmd(r, 'take'))
  const pending = Promise.withResolvers()
  f.answer = () => pending.promise
  const submit = cmd(held, 'submit', { value: ok })
  const abort = new AbortController()
  const original = f.call(submit, abort.signal)
  const a = await f.call(submit)
  assert.equal(f.calls.length, 1)
  await f.bridge(delivery(r))
  const replacement = cmd(a, 'submit', { value: { n: 3 } })
  const b = await f.call(replacement)
  abort.abort()
  assert.equal((await f.call(status(r))).status, 'held')
  assert.ok((await f.call(submit)).error)
  pending.resolve(result(pass)); await original
  assert.equal((await f.call(status(r))).revision, b.revision)
  f.answer = () => result(pass)
  assert.equal((await f.call(replacement)).status, 'completed')
  assert.equal(f.calls.length, 2)
  assert.ok((await f.bridge(delivery(r))).recorded)
  assert.ok((await f.bridge({ ...delivery(r), delivery: 'late' })).error)
})

test('packaged Cordis 0.4 native tool registry reopens suspended runs without legacy events', async t => {
  const { Context } = await import('@deepseek-ai/cordis')
  const { dispatch } = await import('../index.mjs')
  const plugin = await import('../plugin.mjs')
  const dir = mkdtempSync(join(tmpdir(), 'durable-cordis-'))
  const scope = { session: 'parent', workspace: dir }
  const events = [], calls = []
  let protectedState = true
  async function boot(initialize) {
    const ctx = new Context()
    t.after(() => ctx.fiber.dispose())
    for (const name of ['session-data-persisted','session-projection','system-prompt','tools','tool-registry-native','jobs-local','tool-jobs']) {
      const mod = await import(`@deepseek-ai/dsh-${name}`)
      await ctx.plugin(mod.default ?? mod)
    }
    const agent = { id: 'parent', ctx, inbox: { nextStep: [] }, session: { id: 'parent', header: {}, append(type) { events.push(type) } } }
    ctx.provide('agents', new Map([[agent.id, agent]]))
    ctx.provide('workingDirectory', { get: () => dir, ensure: async () => dir })
    ctx.provide('sandboxPolicy', { resolve: () => ({ mode: 'read-only' }) })
    ctx.provide('subagents', { getProvider: () => ({ name: 'spawn', inheritsParentContext: false }),
      capacityOf: () => ({ running: 0, limit: 1 }), startActivation(spec) {
        calls.push(spec)
        return { childId: crypto.randomUUID(), result: Promise.resolve(result(spec.label.includes('validate') ? pass : ok)), dispose() {} }
      } })
    const api = trustedWorkflows(ctx, { file: join(dir, 'profile.db'), profile: 'private', initialize,
      protectedState: () => protectedState, required: () => [], retention: () => 'suppressed',
      authorize(origin, action, { q }, actor) {
        return q.scope.session === agent.id && (origin === 'operator' || (origin === 'bridge' && action === 'deliver') ||
          (origin === 'agent' && actor.id === agent.id && ['start','resume','read','activate','status'].includes(action)))
      } })
    await ctx.plugin(plugin, { globalDir: dir })
    return { ...api, unload: () => ctx.fiber.dispose(), call: (args, name = 'durable_workflow') => dispatch(ctx, agent, t.signal, name, args) }
  }
  const first = await boot(true)
  const plan = { ref: 'v1', input: { type: 'object' }, stages: [{ ...stage, fields: [] }, wait] }
  assert.ok((await first.operator({ scope, op: 'approve', ref: plan.ref, plan })).approved)
  const a = await first.call({ op: 'start', invocation: 'one', ref: 'v1' })
  assert.equal(a.issue, 'waiting')
  await first.unload()
  const second = await boot(false)
  assert.equal((await first.operator({ scope, ...status(a) })).error, 'denied')
  assert.equal((await first.bridge({ ...delivery(a), scope, index: 1 })).error, 'denied')
  assert.ok((await second.bridge({ ...delivery(a), scope, index: 1 })).recorded)
  assert.equal((await second.call({ op: 'resume', runId: a.runId })).status, 'completed')
  assert.equal(calls.length, 4)
  assert.ok(calls.every(c => c.delivery === 'caller' && c.cwd === dir && c.parent.id === 'parent'))
  assert.ok(!events.some(e => e.startsWith('tool-workflow/')))
  protectedState = false
  assert.ok((await second.call(status(a))).error)
  assert.equal((await second.call({ meta: { name: 'synthetic', description: 'offline' }, script: 'return 7' }, 'workflow')).result, 7)
})

const proof = r => cmd(r, 'recover', { reservation: r.reservation, ownerGeneration: r.ownerGeneration,
  startsClosed: true, childrenStopped: true, excluded: true })

test('lost startup remains charged until exact proof, stale termination and controllers lose', async () => {
  const f = await fixture()
  f.cap = 1
  f.required = [['workspace', 1]]
  const old = new AbortController(), a = Promise.withResolvers(), b = Promise.withResolvers()
  f.answer = () => a.promise
  const first = f.call(start, old.signal)
  const duplicate = new AbortController()
  const r = await f.call(start, duplicate.signal); duplicate.abort()
  assert.equal(f.calls[0].spec.signal.aborted, false)
  f.reopen()
  for (const change of [{ startsClosed: false }, { excluded: false }, { childrenStopped: false }, { ownerGeneration: 99 }])
    assert.ok((await f.call({ ...proof(r), ...change })).error)
  assert.equal((await f.call(cmd(r, 'resume'))).reservation, r.reservation)
  const recovered = await f.call(proof(r))
  f.answer = () => b.promise
  const second = f.call(cmd(recovered, 'resume'))
  const pending = await f.call(status(r))
  assert.notEqual(pending.reservation, r.reservation)
  assert.ok((await f.call({ ...proof(r), generation: pending.generation })).error)
  old.abort(); a.resolve(result(ok)); await first
  assert.equal((await f.call(status(r))).reservation, pending.reservation)
  f.answer = () => result(pass)
  b.resolve(result(ok))
  assert.equal((await second).status, 'completed')
  assert.equal((await f.call(cmd(r, 'history'))).history[0].incomplete, true)
})

test('take stops accounting at hold, validator cannot continue after return or stop', async () => {
  for (const op of ['return','stop']) {
    const f = await fixture([wait])
    f.cap = 1
    f.cost = { value: 1.5, unit: 'USD' }
    const r = await f.call(start)
    const held = await f.call(cmd(r, 'take'))
    assert.equal((await f.call(cmd(held, 'submit', { value: ok }))).error, 'missing field')
    await f.bridge(delivery(r))
    const gate = Promise.withResolvers()
    f.answer = () => gate.promise
    const active = f.call(cmd(held, 'submit', { value: ok }))
    f.now = 100
    const changed = await f.call(cmd(held, op))
    assert.ok(f.calls[0].spec.signal.aborted)
    f.now = 150; gate.resolve(result(pass)); await active
    const h = await f.call(cmd(r, 'history'))
    assert.equal(h.stage, 0); assert.equal(h.history[0].ms, 100)
    assert.deepEqual(h.history[0].cost, { value: '1.5', unit: 'USD' })
    f.answer = role => result(role === 'validate' ? pass : { n: 3 })
    assert.equal((await f.call(cmd(changed, 'resume'))).status, op === 'stop' ? 'cancelled' : 'completed')
  }
})

const deep = Array(97).fill(0).reduce(value => [value], 0)
test('deep confirmation persists once and is available for validator and repair', async () => {
  const f = await fixture([publish])
  const receipt = { x: deep[0][0] }
  f.grant = () => true
  f.send = msg => ({ ...ack(msg), receipt })
  f.answer = () => result({ pass: false })
  const r = await f.call(start)
  assert.equal(r.issue, 'rejected')
  f.reopen()
  assert.equal((await f.call(status(r))).reservation, null)
  assert.deepEqual(transaction(f.host, s => s.effects[0].receipt), receipt)
  assert.deepEqual(JSON.parse(f.calls[0].spec.prompt[0].text.split('\n')[1]).receipt, receipt)
  const held = await f.call(cmd(r, 'take'))
  f.answer = () => result(pass)
  assert.equal((await f.call(cmd(held, 'submit', { value: { n: 5 }, receipt }))).status, 'completed')
  assert.equal(f.sends.length, 1)
})

test('callback fields must fit the future attempt before the delivery is consumed', async () => {
  const f = await fixture([{ ...wait, fields: [['event', 'x']] }])
  const r = await f.call(start)
  const q = delivery(r)
  assert.ok((await f.bridge({ ...q, payload: { n: 1, x: deep[0][0][0] } })).error)
  assert.ok((await f.bridge({ ...q, payload: { n: 1, x: 2 } })).wake)
  assert.equal((await f.call(cmd(r, 'resume'))).status, 'completed')
})

test('abort drains one teardown and retains the reservation on failed teardown', async () => {
  for (const fail of [false, true]) {
    const f = await fixture()
    const answer = Promise.withResolvers(), cleanup = Promise.withResolvers()
    let disposals = 0
    f.answer = () => answer.promise
    f.dispose = () => { if (++disposals === 1) return cleanup.promise }
    const abort = new AbortController()
    const running = f.call(start, abort.signal)
    const r = await f.call(start)
    abort.abort(); answer.resolve(result(ok))
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(disposals, 1)
    assert.ok((await f.call(status(r))).reservation)
    if (fail) cleanup.reject(Error('not drained'))
    else cleanup.resolve()
    assert.equal(Boolean((await running).reservation), fail)
  }
})
test('overdeep child candidate releases its reservation without validation', async () => {
  const f = await fixture()
  f.answer = () => result({ ...ok, deep })
  const r = await f.call(start)
  f.reopen()
  assert.equal((await f.call(status(r))).reservation, null)
  assert.equal(r.issue, 'invalid stage output')
  assert.equal(f.calls.length, 1)
})

for (const [kind, invalid] of Object.entries({ missing: null, fractional: { n: 1.5 }, overdeep: { deep } })) test(`confirmation survives ${kind} result, invalid repair, rejection and targeted repair`, async () => {
  const f = await fixture([publish])
  f.grant = () => true
  f.send = msg => ({ ...ack(msg), result: invalid })
  const r = await f.call(start)
  f.reopen()
  assert.equal((await f.call(cmd(r, 'resume'))).issue, 'receipt repair required')
  const hold = await f.call(cmd(r, 'take'))
  for (const change of [{ value: ok, receipt: {} }, { value: {}, receipt: { number: 42 } }])
    assert.ok((await f.call(cmd(hold, 'submit', change))).error)
  f.answer = () => result({ pass: false })
  const rejected = await f.call(cmd(hold, 'submit', { value: ok, receipt: { number: 42 } }))
  assert.equal(rejected.issue, 'rejected')
  f.answer = () => result(pass)
  assert.equal((await f.call(cmd(rejected, 'submit', { value: { n: 5 }, receipt: { number: 42 } }))).status, 'completed')
  assert.equal(f.sends.length, 1)
})

test('unresolved superseded publication blocks rotation; delayed observation cannot separate episodes', async () => {
  const f = await objective(1, [publish])
  f.grant = () => true
  const pending = Promise.withResolvers()
  f.send = () => pending.promise
  const running = f.resume(f.first.current)
  await f.tick(2, false)
  await f.tick(3)
  pending.resolve(ack(f.sends[0]))
  const r = await running
  assert.equal(r.status, 'superseded')
  assert.equal((await f.state()).current, r.runId)
  assert.ok((await f.admit(3)).error)
  await f.call(cmd(r, 'reconcile', ack(f.sends[0])))
  assert.equal((await f.state()).current, null)
  await f.tick(4, false, { sample: f.first.sample })
  await f.tick(5)
  assert.equal((await f.admit(5)).error, 'exhausted')
  await f.tick(6, false); await f.tick(7)
  const second = await f.admit(7)
  assert.equal(second.episode, 2)
  assert.equal(f.calls.length, 0)
})

test('toggle after confirmed send and persistent drift reuse episode receipt and rejection', async () => {
  const f = await objective(3, [publish])
  f.grant = () => true
  f.send = msg => { f.deny.add('activate'); return ack(msg) }
  const a = await f.resume(f.first.current)
  assert.equal(a.issue, 'authority required')
  await f.toggle(false); await f.toggle(true)
  assert.equal((await f.resume(a.runId)).status, 'superseded')
  await f.tick(2)
  const b = await f.admit(2)
  f.deny.clear(); f.answer = () => result({ pass: false })
  const rejected = await f.resume(b.current)
  assert.equal(rejected.issue, 'rejected')
  await f.call(cmd(rejected, 'fail'))
  await f.tick(3)
  const c = await f.admit(3)
  assert.equal((await f.resume(c.current)).error, 'rejected')
  assert.equal(f.sends.length, 1); assert.equal(f.calls.length, 1)
})

test('recovery records measured zero before a stale child settles', async () => {
  const f = await fixture()
  const gate = Promise.withResolvers()
  f.answer = () => gate.promise
  const pending = f.call(start)
  const r = await f.call(start)
  f.cost = { value: 0, unit: 'USD' }
  await f.call(proof(r)); f.reopen()
  f.cost = undefined; gate.resolve(result(ok)); await pending
  assert.deepEqual((await f.call(cmd(r, 'history'))).history[0].cost, { value: '0', unit: 'USD' })
})

test('conflicting callback does not consume an episode receipt or delivery ID', async () => {
  const f = await objective(2, [{ ...wait, effect: publish.effect }])
  f.grant = () => true; f.send = ack
  const r = await f.resume(f.first.current)
  await f.bridge(delivery(r))
  assert.equal((await f.resume(r.runId)).status, 'completed')
  await f.tick(2)
  const next = await f.resume((await f.admit(2)).current)
  assert.equal((await f.bridge({ ...delivery(next), payload: ok })).error, 'invalid delivery')
  assert.ok((await f.bridge(delivery(next))).wake)
  assert.equal((await f.resume(next.runId)).status, 'completed')
  assert.equal(f.sends.length, 1)
})

test('retiring a proven unused adapter entry preserves the profile and unrelated work', async () => {
  for (const op of ['stop', 'fail', 'toggle']) {
    const f = await objective(1, [publish])
    const gate = Promise.withResolvers()
    f.grant = () => true; f.send = () => gate.promise
    const running = f.resume(f.first.current)
    const active = await f.call({ op: 'status', runId: f.first.current })
    const recovered = await f.call({ ...proof(active), notSubmitted: true })
    if (op === 'toggle') await f.toggle(false)
    else await f.call(cmd(recovered, op))
    gate.resolve(null); await running
    f.reopen()
    assert.equal((await f.call(status(active))).status, { stop: 'cancelled', fail: 'failed', toggle: 'superseded' }[op])
    assert.equal((await f.state()).current, null)
    f.send = ack
    assert.equal((await f.call(start)).status, 'completed')
  }
})

test('take before recovery preserves the last unused producer or transport reservation', async () => {
  for (const first of [stage, publish]) {
    const f = await fixture([{ ...first, limits: { produce: 1, send: 1, validate: 1 } }])
    const gate = Promise.withResolvers()
    f.grant = () => true; f.send = () => gate.promise; f.startup = gate.promise
    const pending = f.call(start)
    const held = await f.call(cmd(await f.call(start), 'take'))
    const recovered = await f.call({ ...proof(held), notSubmitted: true })
    gate.resolve(null); await pending
    await f.call(cmd(recovered, 'return')); f.reopen(); f.send = ack
    assert.equal((await f.call(cmd(held, 'resume'))).status, 'completed')
    assert.equal(first.effect ? f.sends[1].send : f.calls[1].childId, held.reservation)
  }
})

test('reconciled overdeep result preserves confirmation for repair', async () => {
  const f = await fixture([publish])
  f.grant = () => true
  const r = await f.call(start)
  const confirmed = await f.call(cmd(r, 'reconcile', { ...ack(f.sends[0]), result: { ...ok, x: deep[0][0] } }))
  f.reopen()
  assert.equal((await f.call(cmd(confirmed, 'resume'))).issue, 'receipt repair required')
  const held = await f.call(cmd(confirmed, 'take'))
  assert.equal((await f.call(cmd(held, 'submit', { value: ok, receipt: { number: 42 } }))).status, 'completed')
  assert.equal(f.sends.length, 1)
})

test('handback keeps an automatic candidate before admission or proven unused validation', async () => {
  for (const crash of [false, true]) {
    const f = await fixture([{ ...stage, limits: { ...stage.limits, produce: 1, validate: 1 } }])
    let checks = 0
    f.host.retention = (_, role) => {
      if (role === 'validate') {
        if (!crash) return 'unsafe'
        if (++checks === 2) throw Error('before submission')
      }
      return 'protected'
    }
    f.reopen(); await f.call(start)
    const r = await f.call(start)
    let held = await f.call(cmd(r, 'take'))
    if (crash) held = await f.call({ ...proof(held), notSubmitted: true })
    await f.call(cmd(held, 'return'))
    f.host.retention = () => 'protected'; f.reopen()
    assert.equal((await f.call(cmd(r, 'resume'))).status, 'completed')
    assert.deepEqual(f.calls.map(c => c.role), ['produce','validate'])
    if (crash) assert.equal(f.calls[1].childId, r.reservation)
  }
})

test('held retry requires an explicit submission in that hold', async () => {
  const f = await fixture()
  f.answer = role => result(role === 'produce' ? ok : null)
  const held = await f.call(cmd(await f.call(start), 'take'))
  const retry = cmd(held, 'retry', { attempt: f.calls[1].childId })
  f.answer = () => result(pass)
  assert.ok((await f.call(retry)).error)
  assert.equal((await f.call(cmd(held, 'submit', { value: ok }))).status, 'held')
  assert.equal((await f.call(retry)).status, 'completed')
})

test('withheld sends retire on terminal transitions; disputed unused starts require proof', async () => {
  for (const op of ['stop', 'fail', 'toggle', 'dispute']) {
    const f = await objective(2, [publish])
    let grants = 0
    f.grant = () => ++grants !== 2; f.send = ack
    const r = await f.resume(f.first.current)
    assert.equal(f.sends.length, 0)
    if (op === 'dispute') {
      await f.tick(1, false); await f.tick(2)
      await f.resume(r.runId); assert.equal(f.sends.length, 0)
      await f.call(cmd(r, 'exclude', { controller: null, excluded: true, notSubmitted: true }))
      assert.equal((await f.resume(r.runId)).status, 'completed')
      assert.equal(f.sends.length, 1)
    } else {
      if (op === 'toggle') await f.toggle(false)
      else await f.call(cmd(r, op))
      assert.equal((await f.state()).current, null)
      assert.equal(transaction(f.host, s => s.effects[0].send), null)
    }
  }
})

test('intervention limits persist, verified unused final validator keeps its charge and identity', async () => {
  for (const role of ['produce','validate']) {
    const f = await objective(2)
    f.answer = kind => result(kind === role ? null : ok)
    let r = await f.resume(f.first.current)
    for (let i = 0; i < 2; i++) {
      f.reopen()
      const attempt = (await f.call(cmd(r, 'history'))).history.at(-1).id
      r = await f.call(cmd(r, role === 'produce' ? 'resume' : 'retry', { attempt }))
    }
    assert.equal(r.issue, 'attempt limit')
    assert.equal(f.calls.filter(c => c.role === role).length, 2)
    await f.tick(2); assert.ok((await f.admit(2)).error)
  }
  const f = await objective(1, [{ ...stage, limits: { ...stage.limits, validate: 1 } }])
  let checks = 0
  f.host.retention = (_, role) => {
    if (role === 'validate' && ++checks === 2) throw Error('crash before submission')
    return 'protected'
  }
  f.reopen()
  await f.resume(f.first.current)
  const r = await f.call({ op: 'status', runId: f.first.current })
  assert.ok(r.reservation)
  f.reopen()
  assert.ok((await f.call({ ...proof(r), excluded: false, notSubmitted: true })).error)
  await f.call({ ...proof(r), notSubmitted: true })
  await Promise.all([f.resume(r.runId), f.resume(r.runId)])
  assert.equal(f.calls.length, 2); assert.equal(f.calls[1].childId, r.reservation)
  assert.equal((await f.call(status(r))).status, 'completed')
})

test('background detaches, restarts by run ID, reports pending not success, and persists kill', async () => {
  const f = await fixture([stage, { ...wait, fields: [] }])
  const plan = { ...f.plan, ref: 'public', input: { type: 'object' }, stages: [{ ...stage, fields: [] }, wait] }
  await f.call({ op: 'approve', ref: plan.ref, plan })
  const q = { op: 'start', invocation: 'job', ref: plan.ref, run_in_background: true }
  const detached = new AbortController()
  const launch = await f.tool(q, detached.signal)
  assert.equal(launch.jobId, 'job')
  detached.abort()
  const notice = await f.jobs[0].done
  assert.deepEqual(notice, { status: 'completed', result: 'Use an authorized foreground lookup for the workflow outcome.' })
  const r = await f.tool({ ...q, run_in_background: false })
  assert.equal(r.issue, 'waiting')
  f.reopen()
  assert.equal((await f.tool(status(r))).status, 'pending')
  await f.bridge({ ...delivery(r), index: 1 })
  assert.equal(f.calls.length, 2)
  await f.tool({ op: 'resume', runId: r.runId, run_in_background: true })
  assert.deepEqual(await f.jobs[1].done, notice)
  assert.equal((await f.tool(status(r))).status, 'completed')
  const gate = Promise.withResolvers()
  f.answer = () => gate.promise
  await f.tool({ ...q, invocation: 'killed' })
  const pending = await f.tool({ ...q, invocation: 'killed', run_in_background: false })
  f.jobs[2].cancel()
  f.reopen()
  assert.equal((await f.tool(status(pending))).status, 'cancelled')
  assert.ok((await f.bridge(delivery(pending))).error)
  assert.ok((await f.call(cmd(pending, 'return'))).error)
  gate.resolve(result(ok)); assert.equal((await f.jobs[2].done).status, 'killed')
  assert.equal((await f.tool({ op: 'resume', runId: pending.runId })).status, 'cancelled')
})

test('background output retains no records or conflicts after read revocation', async () => {
  const f = await fixture([wait])
  const r = await f.call(start)
  for (const q of [status(r), { ...status(r), op: 'history' }, { op: 'start', ref: start.ref, invocation: start.invocation }]) {
    await f.tool({ ...q, run_in_background: true })
  }
  f.deny.add('read')
  for (const job of f.jobs) assert.deepEqual(await job.done, {
    status: 'completed', result: 'Use an authorized foreground lookup for the workflow outcome.',
  })
  assert.equal((await f.tool(status(r))).error, 'denied')
})

test('early callback, passive pending, revoked trigger, validator and replay, missing originals', async () => {
  const f = await fixture([stage, wait])
  f.deny.add('activate')
  const a = await f.call(start)
  const q = { ...delivery(a), index: 1 }
  assert.ok((await f.bridge(q)).error)
  f.deny.clear()
  f.answer = role => { if (role === 'produce') f.deny.add('activate'); return result(role === 'produce' ? ok : pass) }
  assert.equal((await f.call(cmd(a, 'resume'))).issue, 'authority required')
  assert.equal(f.calls.length, 1)
  f.deny.clear(); f.answer = role => result(role === 'produce' ? ok : pass)
  await f.call(cmd(a, 'resume'))
  f.reopen()
  assert.ok((await f.bridge(q)).recorded)
  f.reopen()
  f.deny.add('activate')
  const replay = cmd(a, 'replay', { invocation: 'again', attempt: f.calls[0].childId })
  const branch = await f.call(replay)
  assert.equal(branch.issue, 'authority required')
  await f.call(cmd(a, 'resume'))
  assert.equal(f.calls.length, 2)
  f.deny.clear()
  for (const r of [a,branch]) assert.equal((await f.call(cmd(r, 'resume'))).status, 'completed')
  transaction(f.host, s => { delete s.runs[0].attempts[0].fields })
  assert.equal((await f.call({ ...replay, invocation: 'missing' })).error, 'missing originals')
})

test('rejected proposal never reaches transport; fresh ID cannot expand export and changed arguments conflict', async () => {
  const f = await fixture([stage, { ...publish, fields: next.fields }])
  f.grant = () => true
  f.answer = role => result(role === 'produce' ? ok : { pass: false })
  assert.equal((await f.call(start)).issue, 'rejected')
  assert.equal(f.sends.length, 0)
  const g = await fixture([publish, { ...publish, fields: next.fields }])
  g.grant = ({ request }) => request.args[0] === 1
  g.send = ack
  assert.ok((await g.call(start)).error)
  assert.equal((await g.call({ ...start, invocation: 'other', input: ok })).issue, 'authority required')
  assert.equal(g.sends.length, 1)
})

test('canonical value identity preserves arrays and types; disputed observations and grants are scoped', async () => {
  const f = await objective()
  const value = { n: 1, items: [1, 2] }
  await f.tick(2, true, { data: value })
  assert.ok((await f.tick(2, true, { data: { items: [1,2], n: 1 } })).recorded)
  for (const change of [{ source: 'other' }, { scope: { ...f.scope, session: 'other' } }])
    assert.ok((await f.tick(3, false, change)).error)
  assert.ok((await f.tick(2, true, { data: { ...value, items: [2,1] } })).error)
  assert.equal((await f.resume(f.first.current)).status, 'pending')
  const g = await fixture([wait])
  const r = await g.call({ ...start, input: value })
  assert.ok((await g.call({ ...start, input: { n: 1, items: ['1',2] } })).error)
  const q = { ...delivery(r), payload: value }
  await g.bridge(q)
  assert.ok((await g.bridge({ ...q, payload: { items: [1,2], n: 1 } })).recorded)
  assert.ok((await g.bridge({ ...q, payload: { items: [2,1], n: 1 } })).error)
})

test('unconfigured or overflowing claims never dispatch; alias demand is not free', async () => {
  const f = await fixture()
  f.required = [['CPU', Number.MAX_SAFE_INTEGER]]
  f.limit = Number.MAX_SAFE_INTEGER
  const gate = Promise.withResolvers()
  f.answer = () => gate.promise
  const running = f.call(start)
  const other = { ...start, invocation: 'other' }
  const before = transaction(f.host, s => digest(s))
  assert.ok((await f.call(other)).error)
  assert.equal(transaction(f.host, s => digest(s)), before)
  assert.equal(f.calls.length, 1)
  gate.resolve(result(null)); await running
  f.limit = -1
  assert.ok((await f.call({ ...start, invocation: 'unknown' })).error)
  assert.equal(f.calls.length, 1)
  f.limit = 1; f.required = [['cpu', 1]]
  assert.ok((await f.call({ ...other, input: ok })).runId)
})

test('late pass cannot override definitive rejection committed before acceptance', async () => {
  const f = await fixture()
  const gate = Promise.withResolvers()
  f.answer = role => role === 'validate' ? gate.promise : result(ok)
  const running = f.call(start)
  await new Promise(resolve => setImmediate(resolve))
  transaction(f.host, s => s.rejected.push(s.runs[0].candidate.evidence))
  gate.resolve(result(pass))
  assert.equal((await running).issue, 'rejected')
})

test('exact trusted callback disclosure remains separate from derived output permission', async () => {
  const f = await fixture([{ ...wait, fields: [['event','body']] }, { ...publish, fields: next.fields }])
  const base = f.host.authorize
  let approved = false
  f.host.authorize = (origin, action, detail) => action === 'disclose' && detail.data.path[0] === 'event'
    ? approved && detail.data.request.target === 'project' : base(origin, action, detail)
  f.reopen()
  const a = await f.call(start)
  await f.bridge({ ...delivery(a), payload: { n: 1, body: 'private' } })
  f.grant = () => true; f.send = ack
  assert.equal((await f.call(cmd(a, 'resume'))).issue, 'authority required')
  assert.equal(f.sends.length, 0)
  approved = true
  assert.equal((await f.call(cmd(a, 'resume'))).status, 'completed')
  assert.equal(f.sends.length, 1)
})

test('profile reservations outlive startup across sessions, version refusal and offline reclamation', async () => {
  const f = await fixture(), g = await fixture()
  const waiting = Promise.withResolvers()
  f.required = g.required = [['vm', 1]]
  f.answer = () => waiting.promise
  const first = f.call(start)
  const r = await f.call(start)
  const db = new DatabaseSync(f.host.file)
  db.exec('pragma user_version=9')
  assert.ok((await f.call(cmd(r, 'resume'))).error)
  db.exec('pragma user_version=1'); db.close()
  g.host.file = f.host.file
  g.scope.session = 'different'; g.parent.id = 'different'; g.parent.session.id = 'different'
  g.reopen()
  const plan = { ...g.plan, limits: { vm: 100 } }
  await g.call({ op: 'approve', ref: 'v1', plan })
  const blocked = await g.call(start)
  assert.equal(blocked.issue, 'capacity')
  assert.ok((await g.call(status(r))).error)
  f.parent = null; f.reopen()
  assert.ok((await f.call({ ...proof(r), startsClosed: false })).error)
  assert.equal((await g.call(cmd(blocked, 'resume'))).issue, 'capacity')
  await f.call(proof(r))
  assert.equal((await g.call(cmd(blocked, 'resume'))).status, 'completed')
  waiting.resolve(result(ok)); await first
  assert.equal((await f.call(status(r))).stage, 0)
})

test('unconfirmed publication cannot be supplied before reservation or reused on a changed target', async () => {
  const f = await fixture([publish])
  const r = await f.call(start)
  const held = await f.call(cmd(r, 'take'))
  assert.ok((await f.call(cmd(held, 'submit', { value: ok, receipt: { number: 42 } }))).error)
  assert.equal(f.sends.length, 0)
  const g = await fixture([publish, { ...publish, effect: { ...publish.effect, target: 'other' } }])
  g.grant = () => true; g.send = ack
  assert.equal((await g.call(start)).error, 'effect conflict')
  assert.equal(g.sends.length, 1)
})

test('held validator error survives reopen and requires targeted retry, not duplicate submission', async () => {
  const f = await fixture([wait, next])
  const r = await f.call(start)
  const hold = await f.call(cmd(r, 'take'))
  await f.bridge(delivery(r))
  f.deny.add('activate')
  const submit = cmd(hold, 'submit', { value: ok })
  assert.equal((await f.call(submit)).issue, 'authority required')
  f.deny.clear(); f.answer = () => result(null)
  const failed = await f.call(submit)
  assert.equal(failed.issue, 'validator error')
  f.reopen(); await f.call(submit)
  assert.equal(f.calls.length, 1)
  assert.ok((await f.call(cmd(failed, 'retry', { attempt: 'old' }))).error)
  f.answer = () => result(pass)
  const accepted = await f.call(cmd(failed, 'retry', { attempt: f.calls[0].childId }))
  assert.equal(accepted.stage, 1); assert.equal(accepted.status, 'pending')
  assert.equal(f.calls.length, 2)
  f.answer = role => result(role === 'validate' ? pass : ok)
  assert.equal((await f.call(cmd(accepted, 'resume'))).status, 'completed')
})

test('queued convergence and disable supersede pending work; pending failure blocks another charge', async () => {
  for (const disable of [true,false]) {
    const f = await objective(2)
    f.running = f.cap
    const r = await f.resume(f.first.current)
    if (disable) await f.toggle(false)
    else await f.tick(2, false)
    f.running = 0
    assert.equal((await f.resume(r.runId)).status, 'superseded')
    assert.equal(f.calls.length, 0)
  }
})

test('startup submitted before owner loss cannot be inferred dead from empty capacity snapshot', async () => {
  const f = await fixture()
  const gate = Promise.withResolvers()
  f.startup = gate.promise; f.cap = 1
  const first = f.call(start)
  const a = await f.call(start)
  f.reopen()
  const b = await f.call({ ...start, invocation: 'second' })
  assert.equal(b.issue, 'capacity')
  assert.ok((await f.call({ ...proof(a), startsClosed: false })).error)
  assert.equal(f.calls.length, 1)
  gate.resolve(); await first
  assert.equal((await f.call(cmd(b, 'resume'))).status, 'completed')
})

test('transaction rollback before event commit permits corrected retry after reopen', async () => {
  const f = await fixture([wait])
  const r = await f.call(start)
  const db = new DatabaseSync(f.host.file)
  db.exec(`CREATE TRIGGER interrupt BEFORE UPDATE ON checkpoint BEGIN SELECT RAISE(ABORT, 'crash'); END`)
  assert.ok((await f.bridge(delivery(r))).error)
  db.exec('DROP TRIGGER interrupt'); db.close()
  f.reopen()
  assert.ok((await f.bridge({ ...delivery(r), payload: ok })).recorded)
  f.reopen()
  await f.call(cmd(r, 'resume'))
  assert.match(f.calls[0].spec.prompt[0].text, /"inputs":\[2\]/)
})

test('no logs, raw transcript, or rejected payload copies with or without a masker', async () => {
  for (const available of [true,false]) {
    const f = await fixture()
    const records = []
    const marker = 'input-only-credential'
    f.ctx.logger = { warn: text => records.push(text), error: text => records.push(text) }
    if (available) f.ctx.mask = { mask: () => '[hidden]' }
    records.push(await f.call({ ...start, input: { token: marker } }))
    records.push(await f.bridge({ ...delivery({ runId: 'absent', generation: 1, revision: 0 }), payload: { token: marker } }))
    f.retention = 'unsafe'
    const r = await f.call(start)
    assert.equal(f.calls.length, 0)
    f.retention = available ? 'protected' : 'suppressed'
    f.answer = () => ({ stopReason: 'error', error: marker })
    records.push(await f.call(cmd(r, 'resume')), await f.call(cmd(r, 'history')))
    assert.ok((await f.call(cmd(r, 'transcript'))).error)
    assert.doesNotMatch(JSON.stringify(records), /input-only-credential/)
    assert.doesNotMatch(transaction(f.host, s => JSON.stringify(s)), /input-only-credential/)
  }
})

test('cancelled delayed send keeps uncertainty; child-like results do not authorize reconciliation', async () => {
  const f = await fixture([publish, next])
  const gate = Promise.withResolvers(), ac = new AbortController()
  f.grant = () => true; f.send = () => gate.promise
  const running = f.call(start, ac.signal)
  const a = await f.call(start)
  assert.ok((await f.call(cmd(a, 'reconcile', { ...f.sends[0], found: false }))).error)
  ac.abort(); f.reopen()
  const stopped = await f.call(status(a))
  assert.equal(stopped.status, 'cancelled')
  gate.resolve(ack(f.sends[0])); await running
  await assert.rejects(async () => f.tool(cmd(stopped, 'reconcile', { ...ack(f.sends[0]), pass: true })), { code: 'INVALID_ARGS' })
  assert.equal(transaction(f.host, s => s.effects[0].receipt), undefined)
  assert.equal((await f.call(cmd(stopped, 'reconcile', ack(f.sends[0])))).status, 'cancelled')
  await f.call(cmd(stopped, 'resume'))
  assert.equal(f.calls.length, 0); assert.equal(f.sends.length, 1)
})

test('key order is immaterial for rejected evidence, replay identity and exact requests', async () => {
  const f = await fixture([publish])
  f.grant = () => true
  const r = await f.call(start)
  const { send, request: { target, operation, args } } = f.sends[0]
  f.answer = () => result({ pass: false })
  const value = { n: 1, body: { a: 1, b: true } }
  const confirmed = await f.call(cmd(r, 'reconcile', { send, request: { target, operation, args }, result: value, receipt: ok }))
  const rejected = await f.call(cmd(confirmed, 'resume'))
  const hold = await f.call(cmd(rejected, 'take'))
  assert.equal((await f.call(cmd(hold, 'submit', { value: { body: { b: true, a: 1 }, n: 1 }, receipt: ok }))).error, 'rejected')
  const g = await fixture()
  const a = await g.call(start)
  const replay = { op: 'replay', runId: a.runId, invocation: 'branch', attempt: g.calls[0].childId }
  const b = await g.call(replay)
  assert.deepEqual(await g.call(Object.fromEntries(Object.entries(replay).reverse())), b)
})

test('raw ambiguous producer and verdict tokens cannot authorize publication', async () => {
  for (const text of ['{"n":1,"n":2}', '{"n":1,"x":[{"a":0,"\\u0061":1}]}', '{"n":1.0000000000000001}', '{"n":1e-500}',
    '{"pass":true,"pass":false}', '{"pass":false,"\\u0070ass":true}']) {
    const f = await fixture([stage, publish])
    f.grant = () => true
    const checking = text.includes('pass')
    f.answer = role => checking && role === 'produce' ? result(ok) : { stopReason: 'completed', output: [{ type: 'text', text }] }
    assert.equal((await f.call(start)).issue, checking ? 'validator error' : 'invalid stage output')
    assert.equal(f.sends.length, 0)
  }
})

test('two event bodies need separate wait-specific release grants', async () => {
  const body = { ...wait, fields: [['event','body']] }
  const f = await fixture([body, body, { ...publish, fields: [['outputs','0','n'], ['outputs','1','n']] }])
  const base = f.host.authorize, seen = []
  f.host.authorize = (origin, action, detail) => {
    if (action !== 'disclose' || detail.data.path[0] !== 'event') return base(origin, action, detail)
    seen.push(detail.data.stage)
    return detail.data.stage === 0
  }
  f.reopen(); f.grant = () => true
  const r = await f.call(start)
  for (const index of [0,1]) {
    await f.bridge({ ...delivery(r), index, delivery: String(index), payload: { n: 1, body: 'private' } })
    await f.call(cmd(r, 'resume'))
  }
  assert.deepEqual(seen, [0,1]); assert.equal(f.sends.length, 0)
})

test('handback retires unused manual checks but keeps the charge and pending wait', async () => {
  for (const crash of [false, true]) for (const delivered of [false, true]) {
    const f = await fixture([{ ...wait, fields: stage.fields }])
    let gates = 0
    f.host.retention = () => {
      if (++gates !== 2) return 'protected'
      if (crash) throw Error('before submission')
      return 'unsafe'
    }
    f.reopen()
    const held = await f.call(cmd(await f.call(start), 'take'))
    await f.call(cmd(held, 'submit', { value: ok }))
    let r = await f.call(status(held))
    if (crash) r = await f.call({ ...proof(r), notSubmitted: true })
    if (delivered) assert.ok((await f.bridge(delivery(r))).recorded)
    await f.call(cmd(r, 'return'))
    f.reopen()
    const resumed = await f.call(cmd(r, 'resume'))
    if (!delivered) assert.equal(resumed.issue, 'waiting')
    else assert.equal(resumed.status, 'completed')
    assert.deepEqual(f.calls.map(c => c.role), delivered ? ['produce', 'validate'] : [])
    assert.equal((await f.call(cmd(r, 'history'))).history.length, f.calls.length + 1)
  }
})

test('automatic and confirmed evidence rebound after handback require exact validator retry', async () => {
  for (const first of [stage, publish]) {
    const f = await fixture([first])
    f.grant = () => true; f.send = ack
    f.answer = role => result(role === 'validate' ? null : ok)
    const failed = await f.call(start), attempt = f.calls.at(-1).childId
    const hold = await f.call(cmd(failed, 'take'))
    await f.call(cmd(hold, 'return')); f.reopen()
    f.answer = role => result(role === 'validate' ? pass : ok)
    const pending = await f.call(cmd(failed, 'resume'))
    assert.equal(pending.issue, 'validator error')
    assert.equal(f.calls.filter(c => c.role === 'validate').length, 1)
    assert.equal(f.calls.filter(c => c.role === 'produce').length, first === stage ? 1 : 0)
    assert.equal((await f.call(cmd(pending, 'retry', { attempt }))).status, 'completed')
    assert.equal(f.sends.length, first === publish ? 1 : 0)
  }
  const f = await fixture([wait])
  const r = await f.call(start), hold = await f.call(cmd(r, 'take'))
  await f.bridge(delivery(r))
  f.answer = () => result(null)
  const failed = await f.call(cmd(hold, 'submit', { value: ok }))
  await f.call(cmd(failed, 'return'))
  f.answer = role => result(role === 'validate' ? pass : ok)
  const rebound = await f.call(cmd(r, 'resume'))
  assert.equal(rebound.issue, 'validator error'); assert.equal(f.calls.length, 2)
  assert.equal((await f.call(cmd(rebound, 'retry', { attempt: f.calls[0].childId }))).status, 'completed')
})

test('callback wake cannot retry a failed producer or target another wait', async () => {
  const f = await fixture([wait, wait]), r = await f.call(start)
  const { wake } = await f.bridge(delivery(r))
  assert.ok(wake)
  f.answer = () => result(null)
  await f.call(cmd(r, 'resume', { wake }))
  f.reopen()
  assert.deepEqual(await f.bridge(delivery(r)), { recorded: true })
  await f.call(cmd(r, 'resume', { wake }))
  assert.equal(f.calls.length, 1)
  f.answer = role => result(role === 'validate' ? pass : ok)
  assert.equal((await f.call(cmd(r, 'resume'))).stage, 1)
  await f.bridge({ ...delivery(r), index: 1, delivery: 'lost' })
  assert.deepEqual(await f.bridge(delivery(r)), { recorded: true })
  await f.call(cmd(r, 'resume', { wake }))
  assert.equal(f.calls.length, 3)
  assert.equal((await f.call(cmd(r, 'resume'))).status, 'completed')
})

test('incomplete reservations and sends refuse new work without rewriting state', async () => {
  for (const field of ['live','send']) {
    const f = await fixture([publish]), gate = Promise.withResolvers()
    f.grant = () => true; f.send = () => gate.promise
    const running = f.call(start)
    const db = new DatabaseSync(f.host.file)
    const snapshot = () => db.prepare('select body from checkpoint').get().body
    const original = snapshot()
    transaction(f.host, s => { delete (field === 'send' ? s.effects[0] : s.runs[0].attempts[0])[field] })
    const damaged = snapshot()
    assert.equal((await f.call({ ...start, invocation: 'other' })).error, 'incompatible state')
    assert.equal(snapshot(), damaged); assert.equal(f.sends.length, 1)
    db.prepare('update checkpoint set body=?').run(original); db.close()
    gate.resolve(ack(f.sends[0])); await running
  }
})

test('unrelated host activity and invisible startup both occupy capacity', async () => {
  const f = await fixture(), gate = Promise.withResolvers()
  f.startup = gate.promise; f.running = 1
  const first = f.call(start)
  const other = await f.call({ ...start, invocation: 'other' })
  assert.equal(other.issue, 'capacity'); assert.equal(f.calls.length, 1)
  gate.resolve(); await first
})

test('derived canonical duplicates fail before binding even with a declared minimum', async () => {
  for (const produce of [[], [['cpu',1]]]) {
    const f = await fixture([{ ...stage, claims: { produce } }])
    for (const pair of [['CPU','cpu'], ['cpu','CPU']]) {
      f.required = pair.map(k => [k,1])
      assert.equal((await f.call(start)).error, 'duplicate claim')
    }
    assert.equal(transaction(f.host, s => s.runs.length), 0); assert.equal(f.calls.length, 0)
  }
})

test('generation exhaustion precedes validation and leaves evidence unchanged', async () => {
  const f = await fixture()
  f.answer = () => { f.deny.add('activate'); return result(ok) }
  const r = await f.call(start)
  transaction(f.host, s => { s.runs[0].generation = Number.MAX_SAFE_INTEGER })
  const before = transaction(f.host, s => digest(s))
  f.deny.clear(); f.answer = () => result(pass)
  assert.equal((await f.call(cmd(r, 'resume'))).error, 'invalid integer')
  assert.equal(transaction(f.host, s => digest(s)), before); assert.equal(f.calls.length, 1)
})
