// Shared saved-tool surface for the native and bundled workflow engines.
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
import { defineTool } from '@deepseek-ai/dsh-tools'
import Schema from '@deepseek-ai/schemastery'

export const name = 'dsh-workflows'
export const inject = ['tools', 'systemPrompt', 'workingDirectory', 'sandboxPolicy']

export const Config = Schema.object({
  globalDir: Schema.string().default('~/repos/shared/harness/dsh/workflows').description('Global workflow root.'),
  workflowTool: Schema.string().default('workflow').description('Name the built-in workflow tool is registered under.'),
})

const NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/

export const expandHome = (p) => (p === '~' || p.startsWith('~/') ? join(homedir(), p.slice(1)) : p)

export function checkName(n) {
  if (typeof n !== 'string' || !NAME_RE.test(n)) throw new Error(`invalid workflow name ${JSON.stringify(n)}: use [a-z0-9-], starting with a letter or digit`)
  return n
}

export function findRepoRoot(start) {
  for (let d = resolve(start); ; d = dirname(d)) {
    if (existsSync(join(d, '.git'))) return d
    if (dirname(d) === d) return undefined
  }
}

/** Roots in lookup order, each tagged with its scope. */
export function roots(cwd, globalDir) {
  const repo = cwd && findRepoRoot(cwd)
  if (repo) {
    for (const dir of [join(repo, '.dsh'), join(repo, '.dsh', 'workflows')]) {
      if (lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error('symlinked workflow root')
    }
  }
  return [
    ...(repo ? [{ scope: 'repo', dir: join(repo, '.dsh', 'workflows') }] : []),
    { scope: 'global', dir: expandHome(globalDir) },
  ]
}

function storage(dir, n) {
  const folder = join(dir, checkName(n))
  if (lstatSync(folder, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error(`workflow ${n} may resolve outside ${dir}`)
  for (const file of ['workflow.json', 'script.js']) {
    const stat = lstatSync(join(folder, file), { throwIfNoEntry: false })
    if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new Error(`unsafe workflow file: ${file}`)
  }
  return folder
}

export function readWorkflow(dir, n) {
  const folder = storage(dir, n)
  if (!existsSync(join(folder, 'workflow.json'))) return undefined
  const real = realpathSync(folder)
  const raw = readFileSync(join(real, 'workflow.json'), 'utf8')
  let meta
  try { meta = JSON.parse(raw) } catch { throw new Error('invalid workflow metadata') }
  const script = readFileSync(join(real, 'script.js'), 'utf8')
  return { meta: { ...meta, name: n }, script, path: real }
}

export function resolveWorkflow(rootList, n) {
  for (const r of rootList) {
    const wf = readWorkflow(r.dir, n)
    if (wf) return { ...wf, scope: r.scope }
  }
  throw new Error(`no saved workflow "${n}" (looked in ${rootList.map((r) => r.dir).join(', ')})`)
}

/** Every saved workflow, repo entries shadowing global ones of the same name. */
export function listWorkflows(rootList, forwardQuick) {
  const seen = new Map()
  for (const r of rootList) {
    let names = []
    try { names = readdirSync(r.dir, { withFileTypes: true }).filter((e) => e.isDirectory() || e.isSymbolicLink()).map((e) => e.name) } catch { continue }
    for (const n of names.sort()) {
      if (seen.has(n) || !NAME_RE.test(n)) continue
      try {
        const wf = readWorkflow(r.dir, n)
        // Catalog reads have no classified launch. Keep shadowing, not presentation data.
        if (forwardQuick && wf && Object.hasOwn(wf.meta, 'durable')) { seen.set(n, null); continue }
        if (wf) seen.set(n, { name: n, scope: r.scope, description: String(wf.meta.description ?? ''), ...(wf.meta.whenToUse ? { whenToUse: String(wf.meta.whenToUse) } : {}), path: wf.path })
      } catch (e) {
        seen.set(n, { name: n, scope: r.scope, description: `[unreadable: ${e.message}]`, path: join(r.dir, n) })
      }
    }
  }
  return [...seen.values()].filter(Boolean)
}

/** Write `<dir>/<name>/{workflow.json,script.js}`. Validates everything before touching disk. */
export function saveWorkflow(dir, n, meta, script, overwrite = false) {
  checkName(n)
  if (typeof meta?.description !== 'string' || !meta.description.trim()) throw new Error('meta.description is required')
  if (typeof script !== 'string' || !script.trim()) throw new Error('script is empty')
  const folder = storage(dir, n)
  const files = ['script.js', 'workflow.json']
  if (!overwrite && files.some(file => existsSync(join(folder, file)))) throw new Error(`workflow "${n}" already exists at ${folder}; pass overwrite: true to replace it`)
  const json = JSON.stringify({ ...meta, name: n }, null, 2) + '\n'
  mkdirSync(folder, { recursive: true })
  const stage = mkdtempSync(join(folder, '.save-'))
  try {
    writeFileSync(join(stage, 'workflow.json'), json)
    writeFileSync(join(stage, 'script.js'), script.endsWith('\n') ? script : script + '\n')
    for (const file of files) renameSync(join(stage, file), join(folder, file))
  } finally {
    rmSync(stage, { recursive: true, force: true })
  }
  return folder
}

export const retentionWarning = 'Even rejected calls may be retained by the parent: use only transcript-safe scripts, metadata including keys, and arguments.'
export const quickOutput = {
  type: 'object', additionalProperties: false, properties: {
    kind: { type: 'string', required: true, const: 'quick' },
    runId: { type: 'string', required: true }, result: { type: 'json', required: true },
  },
}
export function renderQuick(value) {
  const kind = typeof value.result === 'string' ? 'released text' : 'control'
  return `Durable workflow ${value.runId} — ${kind}: ${JSON.stringify(value.result)}`
}
const FG = {
  type: 'object', additionalProperties: false, properties: {
    kind: { type: 'string', required: true, const: 'foreground' },
    runId: { type: 'string', required: true },
    agentsStarted: { type: 'integer', required: true },
    result: { type: 'json', required: true },
  },
}
const BG = {
  type: 'object', additionalProperties: false, properties: {
    kind: { type: 'string', required: true, const: 'background' },
    jobId: { type: 'string', required: true },
    runId: { type: 'string', required: true },
  },
}
const jsonOut = (properties) => ({
  schema: { type: 'object', additionalProperties: false, properties },
  render: (_args, v) => [{ type: 'text', text: JSON.stringify(v, null, 2) }],
})

export async function dispatch(ctx, agent, signal, name, args, id = crypto.randomUUID(), toolStep) {
  const calls = [{ type: 'tool-call', id, name, arguments: JSON.stringify(args) }]
  const { results: [{ result }] } = await ctx.tools.execute({ agent, signal, calls, toolStep })
  if (result.isError) throw new Error(result.error.message)
  return result.value
}

export function apply(ctx, config) {
  const cwdOf = async (exec) => {
    if (exec.host || (exec.agent?.session && ctx.workingDirectory.host?.(exec.agent.session))) throw new Error('saved workflows require a local workspace')
    return exec.agent ? await ctx.workingDirectory.ensure(exec.agent, exec.signal) : process.cwd()
  }
  const rootsOf = async (exec) => roots(await cwdOf(exec), config.globalDir)

  // ponytail: the prompt catalog lists the global root only — section text has
  // no agent cwd. Repo-local workflows show up in list_workflows.
  ctx.systemPrompt.section({
    name: 'tool:run_workflow',
    order: 2650,
    text: () => {
      const lines = listWorkflows(roots(undefined, config.globalDir), config.forwardQuick)
        .map((w) => `- ${w.name}: ${w.description}${w.whenToUse ? ` Use when: ${w.whenToUse}` : ''}`)
      return `Saved workflows run with run_workflow({name, args}); prefer one over writing a new ${config.workflowTool} script when it fits. Repo-local ones in <repo>/.dsh/workflows override these; list_workflows shows both.${lines.length ? `\n${lines.join('\n')}` : ' (none saved globally yet)'}`
    },
  })

  ctx.tools.register(defineTool({
    name: 'run_workflow',
    description: `Run a saved workflow by name: loads script and meta from <repo>/.dsh/workflows/<name>/ or the global root and executes them through the ${config.workflowTool} tool. Edits to the saved files apply on the next run.`
      + (config.forwardQuick ? ` ${retentionWarning}` : ''),
    parameters: {
      name: { type: 'string', required: true, description: 'Saved workflow name ([a-z0-9-]).' },
      scope: { type: 'string', enum: ['global', 'repo'], description: 'Fail if a different scope now shadows this selection.' },
      args: { type: 'object', additionalProperties: true, description: 'JSON input exposed to the script as `args`.' },
      run_in_background: { type: 'boolean', description: 'Run as a background job; the return value arrives with the completion notice.' },
    },
    output: {
      schema: { oneOf: config.forwardQuick ? [BG, FG, quickOutput] : [BG, FG] },
      render: (args, v) => [{
        type: 'text',
        text: v.kind === 'quick' ? renderQuick(v) : v.kind === 'background'
          ? `workflow "${args.name}" started in the background as job ${v.jobId}; check on it with job_output, stop it with job_kill.`
          : `workflow "${args.name}" completed (${v.agentsStarted} agents).\nReturn value:\n${JSON.stringify(v.result, null, 2)}`,
      }],
    },
    async execute(args, exec) {
      const delivery = config.forwardQuick?.(args, exec)
      if (delivery?.original) return delivery.run(delivery.original)
      const wf = resolveWorkflow(await rootsOf(exec), args.name)
      if (args.scope && args.scope !== wf.scope) throw new Error('workflow scope changed; refresh the catalog')
      const input = {
        script: wf.script, meta: wf.meta,
        ...(args.args !== undefined ? { args: args.args } : {}),
        ...(args.run_in_background ? { run_in_background: true } : {}),
      }
      if (config.forwardQuick && Object.hasOwn(wf.meta, 'durable')) {
        if (!delivery || config.workflowTool !== 'workflow') throw new Error('durable forwarding denied')
        return delivery.run(input)
      }
      if (!ctx.tools.executable) return dispatch(ctx, exec.agent, exec.signal, config.workflowTool, input, exec.rootCallId, exec.toolStep)
      const tool = ctx.tools.executable(config.workflowTool, exec.agent)
      if (!tool) throw new Error(`the "${config.workflowTool}" tool is not available to this agent`)
      return tool.execute(input, exec)
    },
    presentCall: (args) => ({ card: 'generic', title: config.forwardQuick ? 'Saved workflow' : `run_workflow: ${args.name}` }),
  }))

  ctx.tools.register(defineTool({
    name: 'list_workflows',
    description: 'List saved workflows (repo-local first, then global) with scope, description and folder path. Edit one by editing its workflow.json / script.js in place.',
    parameters: {},
    output: jsonOut({ workflows: { type: 'json', required: true } }),
    async execute(_args, exec) {
      return { workflows: listWorkflows(await rootsOf(exec), config.forwardQuick) }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'save_workflow',
    description: `Save a ${config.workflowTool}-tool script under a name so run_workflow can run it later. Same script contract and meta shape as the ${config.workflowTool} tool.`,
    parameters: {
      name: { type: 'string', required: true, description: 'Workflow name ([a-z0-9-]); becomes the folder name and meta.name.' },
      meta: { type: 'object', additionalProperties: true, required: true, description: '{description, whenToUse?, phases?} as the workflow tool takes it.' },
      script: { type: 'string', required: true, description: 'The plain JavaScript body, ending with `return <value>`.' },
      scope: { type: 'string', enum: ['global', 'repo'], description: 'global (default) or repo (<repo>/.dsh/workflows).' },
      overwrite: { type: 'boolean', description: 'Replace an existing workflow of the same name in that scope.' },
    },
    output: jsonOut({ path: { type: 'string', required: true }, scope: { type: 'string', required: true } }),
    async execute(args, exec) {
      const scope = args.scope ?? 'global'
      const root = (await rootsOf(exec)).find((r) => r.scope === scope)
      if (!root) throw new Error('scope "repo" needs a git repository at or above the working directory')
      const policy = ctx.sandboxPolicy.resolve({ session: exec.agent?.session })
      if (policy.mode !== 'danger-full-access') {
        const allowed = [policy.workspaceRoot, ...(policy.additionalWritableRoots ?? [])]
        if (policy.mode !== 'workspace-write' || scope !== 'repo' || !allowed.some(p => resolve(root.dir).startsWith(resolve(p) + sep))) {
          throw new Error('workflow destination is not writable under the session policy')
        }
      }
      return { path: saveWorkflow(root.dir, args.name, args.meta, args.script, args.overwrite === true), scope }
    },
  }))
}
