import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { dispatch, readWorkflow, saveWorkflow } from '../index.mjs'

const tmp = () => mkdtempSync(join(tmpdir(), 'catalog-'))
const meta = { description: 'fixture' }

test('read and overwrite refuse linked files and directories', () => {
  const root = tmp()
  const outside = saveWorkflow(tmp(), 'outside', meta, 'return 1')
  mkdirSync(join(root, 'file'))
  symlinkSync(join(outside, 'script.js'), join(root, 'file/script.js'))
  symlinkSync(outside, join(root, 'folder'))
  for (const name of ['file', 'folder']) {
    assert.throws(() => readWorkflow(root, name), /outside|unsafe/)
    assert.throws(() => saveWorkflow(root, name, meta, 'return 2', true), /outside|unsafe/)
  }
})

let legacy = false
try { import.meta.resolve('@deepseek-ai/dsh-tool-workflow'); legacy = true } catch {}

test('0.4 native registry: session catalog, launch, collect, cancel and policy', { skip: legacy, timeout: 20000 }, async t => {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  for (const name of ['session-data-persisted', 'session-projection', 'system-prompt', 'tools', 'tool-registry-native', 'jobs-local', 'tool-jobs']) {
    const mod = await import(`@deepseek-ai/dsh-${name}`)
    await ctx.plugin(mod.default ?? mod)
  }
  const events = []
  const agent = { id: 'parent', ctx, inbox: { nextStep: [] }, session: { id: 'parent', header: {}, append(type, data) { events.push({ type, data }) } } }
  const repo = tmp()
  mkdirSync(join(repo, '.git'))
  let route, mode = 'workspace-write'
  ctx.provide('agents', new Map([[agent.id, agent]]))
  ctx.provide('workingDirectory', { ensure: async () => repo, get: () => repo })
  ctx.provide('sandboxPolicy', { resolve: () => ({ mode, workspaceRoot: repo }) })
  ctx.provide('subagents', { getProvider: () => ({ name: 'spawn', inheritsParentContext: false, capabilities: {} }) })
  ctx.provide('connection', { fetch: { register(r) { route = r; return () => {} } } })
  await ctx.plugin(await import('../plugin.mjs'), { globalDir: tmp() })
  assert.equal(route.path, '/dsh-workflows')
  const call = (name, args) => dispatch(ctx, agent, new AbortController().signal, name, args)
  const post = async (action, data = {}) => {
    const response = await route.fetch(new Request('http://localhost/dsh-workflows', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: agent.id, action, ...data }),
    }))
    const body = await response.json()
    if (!response.ok) throw new Error(body.error)
    return body
  }
  const entry = { name: 'demo', scope: 'repo' }
  const input = { ...entry, meta, script: 'phase("Build"); return args.x + 1' }
  await assert.rejects(post('list', { sessionId: 'missing' }), /live parent/)
  await assert.rejects(post('save', { ...input, scope: 'global' }), /not writable/)
  await post('save', input)
  await assert.rejects(post('save', input), /already exists/)
  assert.equal((await post('list')).workflows[0].name, entry.name)
  assert.equal((await post('read', entry)).script.trim(), input.script)
  assert.equal((await call('run_workflow', { ...entry, args: { x: 41 } })).result, 42)
  const bg = await post('run', { ...entry, args: { x: 41 } })
  const output = await call('job_output', { job_id: bg.jobId, wait: true, timeout_ms: 5000 })
  assert.match(JSON.stringify(output), /42/)
  await post('save', { ...input, overwrite: true, script: 'while(true) {}' })
  const slow = await post('run', entry)
  await call('job_kill', { job_id: slow.jobId })
  assert.match(JSON.stringify(await call('job_output', { job_id: slow.jobId, wait: true, timeout_ms: 5000 })), /killed|cancelled/)
  assert.ok(events.some(e => e.type === 'tool-workflow/run-end' && e.data.runId === slow.runId && e.data.stopReason === 'cancelled'))
  mode = 'read-only'
  await assert.rejects(post('save', { ...input, overwrite: true }), /not writable/)
  ctx.tools.guard(exec => exec.name === 'workflow' ? 'workflow forbidden' : undefined)
  await assert.rejects(post('run', entry), /workflow forbidden/)
})
