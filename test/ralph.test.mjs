import { test } from 'node:test'
import assert from 'node:assert/strict'
import { installRalph } from '../ralph.mjs'

const more = { status: 'continue', summary: 'first pass', evidence: [], nextSteps: ['verify'], blocker: '' }
const done = { status: 'complete', summary: 'finished', evidence: ['checks passed'], nextSteps: [], blocker: '' }
const blocked = { ...more, status: 'blocked', blocker: 'missing decision' }

function fixture(reports, config) {
  const calls = []
  const disposed = []
  const controller = new AbortController()
  const events = []
  const parent = { id: 'synthetic-parent', session: { append: (type, data) => events.push({ type, data }) } }
  const provider = { name: 'spawn', inheritsParentContext: false, capabilities: {} }
  let tool
  const ctx = {
    tools: { register(value) { tool = value } },
    systemPrompt: { section(section) { assert.match(section.text, /ONLY when the direct human/) } },
    workingDirectory: { ensure: async () => '/synthetic' },
    subagents: {
      getProvider: name => name === 'spawn' ? provider : undefined,
      async startActivation(spec) {
        const childId = spec.childId ?? `fresh-${calls.length}`
        const report = reports[calls.length]
        calls.push({ spec, childId })
        const result = typeof report === 'function' ? report(spec) : Promise.resolve({
          stopReason: report === undefined ? 'failed' : 'completed',
          output: [{ type: 'text', text: JSON.stringify(report ?? done) }],
        })
        return { childId, result, async dispose() { disposed.push(childId) } }
      },
    },
  }
  installRalph(ctx, config)
  assert.equal(tool.name, 'ralph')
  const run = args => tool.execute({ objective: '  synthetic objective  ', ...args }, { agent: parent, signal: controller.signal, callId: 'synthetic-call' })
  return { calls, disposed, parent, provider, controller, tool, run, events }
}

test('ralph uses two fresh caller activations, preserving only the previous report', async () => {
  const f = fixture([more, done])
  const value = await f.run()
  assert.ok(value.runId)
  assert.equal(f.events[0].data.callId, 'synthetic-call')
  assert.equal(f.events.at(-1).type, 'tool-workflow/run-end')
  assert.equal(f.events.at(-1).data.runId, value.runId)
  assert.equal(value.agentsStarted, 2)
  assert.deepEqual(value.result, { status: 'complete', roundsStarted: 2, report: done })
  assert.match(f.tool.output.render({}, value)[0].text, /worker reported completion after 2 rounds/)
  assert.equal(f.calls.length, 2)
  assert.notEqual(f.calls[0].childId, f.calls[1].childId)
  assert.deepEqual(f.disposed, f.calls.map(c => c.childId))
  for (const { spec } of f.calls) {
    assert.equal(spec.parent, f.parent)
    assert.equal(spec.delivery, 'caller')
    assert.equal(spec.provider, 'spawn')
    assert.match(spec.prompt[0].text, /Immutable objective:\nsynthetic objective\n/)
  }
  assert.match(f.calls[0].spec.prompt[0].text, /round: 1 of 256/)
  assert.doesNotMatch(f.calls[0].spec.prompt[0].text, /first pass/)
  assert.match(f.calls[1].spec.prompt[0].text, /first pass/)
})

test('ralph returns blocker immediately and enforces the requested round bound', async () => {
  const f = fixture([blocked, done])
  assert.deepEqual((await f.run()).result, { status: 'blocked', roundsStarted: 1, report: blocked })
  assert.equal(f.calls.length, 1)
  const g = fixture([more, more, done])
  assert.deepEqual((await g.run({ maxRounds: 2 })).result, { status: 'budget-limited', roundsStarted: 2, report: more })
  assert.equal(g.calls.length, 2)
})

test('ralph rejects unsafe invocation and inherited context before dispatch', async () => {
  const f = fixture([])
  for (const maxRounds of [0, -1, 1.5, 257]) await assert.rejects(f.run({ maxRounds }), /maxRounds/)
  await assert.rejects(f.run({ objective: ' ' }), /objective/)
  f.provider.inheritsParentContext = true
  await assert.rejects(f.run(), { code: 'RALPH_PROVIDER_UNSUPPORTED' })
  assert.equal(f.calls.length, 0)
})

test('ralph fails closed on missing evidence, oversized handoff and failed child', async () => {
  await assert.rejects(fixture([{ ...done, evidence: [] }]).run(), /needs evidence/)
  await assert.rejects(fixture([more], { maxHandoffChars: 20 }).run(), /maxHandoffChars/)
  await assert.rejects(fixture([more, undefined]).run(), { code: 'RALPH_ROUND_FAILED', message: /Last successful handoff:[\s\S]*first pass/ })
})

test('parent stop aborts active child, prevents later rounds and never returns partial success', { timeout: 5000 }, async () => {
  const started = Promise.withResolvers()
  const f = fixture([spec => new Promise(resolve => {
    spec.signal.addEventListener('abort', () => resolve({ stopReason: 'cancelled', output: [] }), { once: true })
    started.resolve()
  }), done])
  const check = assert.rejects(f.run(), { name: 'AbortError' })
  await started.promise
  f.controller.abort()
  await check
  assert.equal(f.calls.length, 1)
  assert.equal(f.calls[0].spec.signal.aborted, true)
  await assert.rejects(f.run(), { name: 'AbortError' })
  assert.equal(f.calls.length, 1)
})
