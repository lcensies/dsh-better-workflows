import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { installRuntime } from '../runtime.mjs'

const meta = { name: 'discovery', description: 'fixture' }
const completed = text => ({ stopReason: 'completed', output: [{ type: 'text', text }] })

function fixture({ seedSupport = true, answer = () => completed('ok'), open, start } = {}) {
  const cwd = mkdtempSync(join(tmpdir(), 'dsh-workflow-discovery-'))
  const tools = new Map(), calls = [], opened = []
  const route = { provider: 'p1', model: 'm1' }
  const agent = { id: 'owner', session: { append() {} }, model: { current: () => route } }
  const exec = { agent, signal: new AbortController().signal, callId: 'c' }
  const providers = { spawn: {}, fork: { continuable: true, inheritsParentContext: true } }
  const sessions = {
    async open(id, options) {
      opened.push({ id, options })
      if (open) return open(id)
      return { header: { parentSession: 'owner', origin: 'subagent' }, seq: 7, persistedEventCount: 7, id }
    },
  }
  const ctx = {
    tools: { register: t => tools.set(t.name, t), executable: name => tools.get(name) },
    systemPrompt: { section() {} }, workingDirectory: { ensure: async () => cwd },
    get: name => name === 'sessionData' ? sessions : undefined,
    subagents: {
      ...(seedSupport ? { supportsWorkflowSeed: true } : {}),
      getProvider: name => providers[name],
      async startActivation(spec) {
        calls.push(spec)
        if (start) start(spec, route)
        return { childId: `child-${calls.length}`, result: Promise.resolve(answer(spec)), dispose: async () => {} }
      },
    },
  }
  installRuntime(ctx)
  const run = script => tools.get('workflow').execute({ meta, script }, exec)
  return { run, calls, opened, route }
}

test('forks inherit the stored discovery session through the managed fork provider', async () => {
  const { run, calls, opened } = fixture()
  const { result } = await run(`
    const seed = await discover('map the change', { label: 'discovery' })
    const a = await agent('lens a', { fork: seed, label: 'a' })
    const b = await agent('lens b', { fork: seed, label: 'b' })
    return { seed: typeof seed, a, b }`)
  assert.deepEqual(result, { seed: 'string', a: 'ok', b: 'ok' })
  assert.equal(calls[0].provider, 'spawn')
  assert.equal(calls[0].workflowSeed, undefined)
  assert.deepEqual(opened.map(o => [o.id, o.options.mode]), [['child-1', 'read']])
  for (const spec of calls.slice(1)) {
    assert.equal(spec.provider, 'fork')
    assert.equal(spec.workflowSeed.id, 'child-1')
    assert.deepEqual(spec.agentOptions, { provider: 'p1', model: 'm1' })
    assert.equal(spec.delivery, 'caller')
  }
})

test('discover is absent on runtimes without seed support; scripts feature-test it', async () => {
  const { run, calls } = fixture({ seedSupport: false })
  const { result } = await run(`return typeof discover === 'function' ? await discover('x') : await agent('plain')`)
  assert.equal(result, 'ok')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].provider, 'spawn')
})

test('unknown, forged or foreign handles never select a session', async () => {
  const { run, calls } = fixture()
  await assert.rejects(run(`return agent('x', { fork: 'child-1' })`), /unknown to this run/)
  await assert.rejects(run(`return agent('x', { fork: 42 })`), /must be a string/)
  const first = fixture()
  const { result: handle } = await first.run(`return discover('x')`)
  await assert.rejects(run(`return agent('x', { fork: ${JSON.stringify(handle)} })`), /unknown to this run/)
  assert.equal(calls.length, 0)
})

test('forks keep the inherited route; discover takes only label and phase', async () => {
  const { run } = fixture()
  await assert.rejects(run(`const s = await discover('x'); return agent('y', { fork: s, model: 'weak' })`), /cannot change the model route/)
  await assert.rejects(run(`return discover('x', { model: 'weak' })`), /not supported/)
  await assert.rejects(run(`return discover('x', { provider: 'weak' })`), /not supported/)
  await assert.rejects(run(`const s = await discover('x'); return agent('y', { fork: s, provider: 'weak' })`), /cannot change the model route/)
  await assert.rejects(run(`return discover('x', { effort: 'low' })`), /discover\(\) option/)
  await assert.rejects(run(`return discover('x', { schema: { type: 'object' } })`), /not supported/)
})

test('failed discovery or unusable snapshot yields null, not a summary handle', async () => {
  const failed = fixture({ answer: () => ({ stopReason: 'error', output: [] }) })
  assert.equal((await failed.run(`return discover('x')`)).result, null)
  assert.equal(failed.opened.length, 0)
  for (const data of [
    { header: { parentSession: 'other', origin: 'subagent' }, seq: 3, persistedEventCount: 3 },
    { header: { parentSession: 'owner', origin: 'user' }, seq: 3, persistedEventCount: 3 },
    { header: { parentSession: 'owner', origin: 'subagent' }, seq: 0, persistedEventCount: 0 },
    { header: { parentSession: 'owner', origin: 'subagent' }, seq: 5, persistedEventCount: 4 },
  ]) {
    const f = fixture({ open: () => data })
    assert.equal((await f.run(`return discover('x')`)).result, null)
  }
  const throwing = fixture({ open: () => { throw Object.assign(new Error('/secret/path'), { code: 'NOT_FOUND' }) } })
  assert.equal((await throwing.run(`return discover('x')`)).result, null)
})

test('forks stay on the route that wrote the discovery after the caller switches model', async () => {
  const f = fixture({ start: (spec, route) => { if (spec.label === 'discovery') route.model = 'm2' } })
  await f.run(`const s = await discover('x', { label: 'discovery' }); return agent('y', { fork: s })`)
  assert.deepEqual(f.calls[1].agentOptions, { provider: 'p1', model: 'm1' })
})

test('a discovery that cannot start yields null and the run continues', async () => {
  const f = fixture({ start: spec => { if (spec.label === 'discovery') throw new Error('admission denied') } })
  const { result } = await f.run(`const s = await discover('x', { label: 'discovery' }); return [s, await agent('y')]`)
  assert.deepEqual(result, [null, 'ok'])
})

test('a discovery whose result rejects yields null and the run continues', async () => {
  const f = fixture({ answer: spec => spec.label === 'discovery' ? Promise.reject(new Error('capture failed')) : completed('ok') })
  const { result } = await f.run(`const s = await discover('x', { label: 'discovery' }); return [s, await agent('y')]`)
  assert.deepEqual(result, [null, 'ok'])
  assert.equal(f.opened.length, 0)
})

test('a newer discovery supersedes older handles', async () => {
  const { run } = fixture()
  await assert.rejects(run(`const a = await discover('x'); await discover('y'); return agent('z', { fork: a })`), /unknown to this run/)
})

test('discover needs the in-process spawn provider', async () => {
  const { canDiscover } = await import('../engine/host.mjs')
  const fork = { continuable: true, inheritsParentContext: true }
  const ctx = { subagents: { supportsWorkflowSeed: true, getProvider: () => fork }, get: () => ({ open() {} }) }
  assert.equal(canDiscover(ctx, 'spawn'), true)
  assert.equal(canDiscover(ctx, 'acp'), false)
  assert.equal(canDiscover({ ...ctx, subagents: { getProvider: () => fork } }, 'spawn'), false)
  assert.equal(canDiscover({ ...ctx, subagents: { supportsWorkflowSeed: true, getProvider: () => ({}) } }, 'spawn'), false)
})

test('a refused fork runs the same reader independently instead of ending the run', async () => {
  const f = fixture({ start: spec => { if (spec.provider === 'fork') throw Object.assign(new Error('refused'), { code: 'NOT_RESUMABLE' }) } })
  const { result } = await f.run(`const s = await discover('x'); return agent('lens', { fork: s, label: 'lens' })`)
  assert.equal(result, 'ok')
  const lens = f.calls.filter(c => c.label === 'lens')
  assert.deepEqual(lens.map(c => c.provider), ['fork', 'spawn'])
  assert.equal(lens[1].workflowSeed, undefined)
  assert.equal(lens[1].agentOptions, undefined)
})
