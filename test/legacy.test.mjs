import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

let skip = false
try {
  import.meta.resolve('@deepseek-ai/dsh-tool-executor-native')
} catch (error) {
  if (error.code !== 'ERR_MODULE_NOT_FOUND') throw error
  skip = 'requires legacy DSH runtime'
}

test('legacy Cordis runs inline and saved PTC workflows with native job control', { skip, timeout: 15000 }, async t => {
  const home = mkdtempSync(join(tmpdir(), 'legacy-workflow-'))
  const env = process.env
  process.env = { ...env, HOME: home, DSH_HOME: home }
  t.after(() => {
    process.env = env
    rmSync(home, { recursive: true, force: true })
  })
  const { Context } = await import('@deepseek-ai/cordis')
  const workflows = await import('../index.mjs')
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  ctx.provide('workingDirectory', { ensure: async () => home })
  ctx.provide('sandboxPolicy', { resolve: () => ({ mode: 'danger-full-access', workspaceRoot: home }) })
  const started = Promise.withResolvers()
  ctx.provide('subagents', {
    getProvider: () => ({}),
    startActivation({ request, signal }) {
      const prompt = request.prompt[0].text
      if (prompt === 'hold') started.resolve(signal)
      return {
        childId: crypto.randomUUID(),
        result: prompt === 'hold' ? new Promise(() => {}) : Promise.resolve({
          output: [{ type: 'text', text: `child:${prompt}` }], stopReason: 'completed',
        }),
        dispose() {},
      }
    },
  })
  for (const name of ['session-projection', 'system-prompt', 'tools', 'tool-executor-native', 'jobs-local', 'tool-jobs',
    'fs-local', 'subprocess-local', 'sandbox-local', 'ptc-runtime-node', 'workflow-ptc', 'tool-workflow']) {
    const plugin = await import(`@deepseek-ai/dsh-${name}`)
    await ctx.plugin(plugin.default ?? plugin)
  }
  await ctx.plugin(workflows, { globalDir: join(home, 'workflows') })
  const agent = {
    ctx, id: 'parent', session: { id: 'parent', header: {}, append() {} },
    inbox: { nextStep: [] }, inject() {},
  }
  ctx.provide('agents', { get: id => id === agent.id ? agent : undefined })
  const call = (name, args) => workflows.dispatch(ctx, agent, t.signal, name, args)
  const meta = { name: 'echo', description: 'Echo a synthetic response' }
  const script = 'return await agent(args.prompt)'
  const inline = await call('workflow', { script, meta, args: { prompt: 'inline' } })
  assert.equal(inline.kind, 'foreground')
  assert.equal(inline.result, 'child:inline')

  await call('save_workflow', { name: meta.name, meta, script })
  const run = prompt => call('run_workflow', { name: meta.name, args: { prompt }, run_in_background: true })
  const output = job_id => call('job_output', { job_id, wait: true, timeout_ms: 5000 })
  const saved = await run('saved')
  assert.equal(saved.kind, 'background')
  const completed = await output(saved.jobId)
  assert.equal(completed.job.status, 'completed')
  assert.match(completed.text, /child:saved/)

  const held = await run('hold')
  const signal = await started.promise
  const kill = await call('job_kill', { job_id: held.jobId })
  assert.equal(kill.outcome, 'cancellation-requested')
  assert.equal((await output(held.jobId)).job.status, 'killed')
  assert.ok(signal.aborted)
})
