// Runs against the installed kernel: NODE_PATH must reach @deepseek-ai/* (see README).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply, listWorkflows, readWorkflow, resolveWorkflow, roots, saveWorkflow } from '../index.mjs'

const tmp = () => mkdtempSync(join(tmpdir(), 'dshwf-'))

function fixture() {
  const base = tmp()
  const repo = join(base, 'repo'); mkdirSync(join(repo, '.git'), { recursive: true }); mkdirSync(join(repo, 'sub'))
  const global = join(base, 'global')
  saveWorkflow(global, 'hello', { description: 'global hello' }, 'return 1')
  saveWorkflow(global, 'only-global', { description: 'g' }, 'return 2')
  saveWorkflow(join(repo, '.dsh', 'workflows'), 'hello', { description: 'repo hello' }, 'return 3')
  return { base, repo, global }
}

test('repo overrides global; lookup from a subdirectory', () => {
  const { repo, global } = fixture()
  const r = roots(join(repo, 'sub'), global)
  assert.equal(resolveWorkflow(r, 'hello').meta.description, 'repo hello')
  assert.equal(resolveWorkflow(r, 'only-global').scope, 'global')
  assert.deepEqual(listWorkflows(r).map((w) => [w.name, w.scope]), [['hello', 'repo'], ['only-global', 'global']])
})

test('unsafe names and symlink escapes are refused', () => {
  const { base, global } = fixture()
  for (const n of ['../x', 'A', '', 'a/b', '.hidden']) assert.throws(() => readWorkflow(global, n), /invalid workflow name/)
  const outside = join(base, 'outside'); saveWorkflow(outside, 'evil', { description: 'e' }, 'return 0')
  symlinkSync(join(outside, 'evil'), join(global, 'evil'))
  assert.throws(() => readWorkflow(global, 'evil'), /outside/)
})

test('save refuses overwrite unless asked; edits apply without reload', () => {
  const { global } = fixture()
  assert.throws(() => saveWorkflow(global, 'hello', { description: 'x' }, 'return 9'), /already exists/)
  saveWorkflow(global, 'hello', { description: 'x' }, 'return 9', true)
  writeFileSync(join(global, 'hello', 'script.js'), 'return 10\n')
  assert.equal(readWorkflow(global, 'hello').script, 'return 10\n')
})

test('run_workflow delegates to the workflow tool with the saved script', async () => {
  const { repo, global } = fixture()
  const tools = new Map(); const sections = []; let seen
  tools.set('workflow', { execute: async (a) => { seen = a; return { kind: 'foreground', runId: 'r', agentsStarted: 0, result: 3 } } })
  const ctx = {
    tools: { register: (d) => tools.set(d.name, d), executable: (n) => tools.get(n) },
    systemPrompt: { section: (s) => sections.push(s) },
    workingDirectory: { ensure: async () => repo },
  }
  apply(ctx, { globalDir: global, workflowTool: 'workflow' })
  const exec = { agent: {}, signal: new AbortController().signal }
  const out = await tools.get('run_workflow').execute({ name: 'hello', args: { x: 1 } }, exec)
  assert.equal(out.result, 3)
  assert.deepEqual(seen, { script: 'return 3\n', meta: { description: 'repo hello', name: 'hello' }, args: { x: 1 } })
  assert.match(sections[0].text(), /- hello: global hello/)
  await assert.rejects(tools.get('run_workflow').execute({ name: 'nope' }, exec), /no saved workflow/)
})
