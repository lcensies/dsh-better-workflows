// Adapted from @deepseek-ai/dsh-workflow-ptc 0.3.0-rc.5 host.ts (DeepSeek, MIT; see LICENSE).
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFileSync, realpathSync } from 'node:fs'
import { dirname } from 'node:path'
import { createRequire } from 'node:module'
import { WorkflowError } from './meta.mjs'

const { assertObjectJsonSchema, validateJsonSchemaValue } = createRequire(import.meta.url)('@deepseek-ai/dsh-tools')
const guest = readFileSync(new URL('./guest.js', import.meta.url), 'utf8')
const worker = readFileSync(new URL('./worker.mjs', import.meta.url), 'utf8')
const maxBytes = 4 * 1024 * 1024

// Mount only the Node loader and its library directories, not /nix/store, the
// plugin, or the user's cwd. Nix's libgcc can be a symlink into another output.
function launch() {
  const dirs = new Set(process.report.getReport().sharedObjects
    .filter(path => /^\/nix\/store\/[^/]+\/lib(?:64)?\/[^/]+\.so(?:\.\d+)*$/.test(path))
    .flatMap(path => [dirname(path), dirname(realpathSync(path))]))
  return spawn('prlimit', [
    '--as=2147483648', '--cpu=60', '--core=0', '--', 'bwrap',
    '--unshare-all', '--die-with-parent', '--clearenv', '--chdir', '/',
    '--ro-bind', process.execPath, '/node', ...[...dirs].flatMap(dir => ['--ro-bind', dir, dir]),
    '/node', '--permission', '--disable-wasm-trap-handler', '--max-old-space-size=128', '--input-type=module', '--eval', worker,
  ], { cwd: '/', detached: true, env: { PATH: process.env.PATH } })
}

function check(condition, message = 'invalid workflow worker message') {
  if (!condition) throw new WorkflowError(message, 'INVALID_ARGUMENT')
}

function roundFields(round) {
  if (round === undefined) return {}
  check(Number.isSafeInteger(round) && round > 0, 'round must be a positive safe integer')
  return { round }
}

function checkDepth(value, remaining) {
  if (value === null || typeof value !== 'object') return
  check(remaining > 0, 'workflow message nesting limit exceeded')
  for (const key of Object.keys(value)) checkDepth(value[key], remaining - 1)
}

function outcome(result, schema) {
  if (result.stopReason !== 'completed') return null
  const text = result.output.filter(block => block.type === 'text').map(block => block.text).join('')
  if (!schema) return text
  // DSH 0.4 removed outputSchema from activations. Never deliver unchecked text as a structured result.
  try {
    const value = JSON.parse(text)
    return validateJsonSchemaValue(schema, value).length === 0 ? value : null
  } catch { return null }
}

// discover() needs a runtime that forks a managed sibling from a finished child's stored session.
export function canDiscover(ctx, subagentProvider) {
  const fork = ctx.subagents?.getProvider?.('fork')
  return subagentProvider === 'spawn' && ctx.subagents?.supportsWorkflowSeed === true && typeof ctx.get?.('sessionData')?.open === 'function' &&
    fork?.continuable === true && fork.inheritsParentContext === true
}

function routeOf(agent) {
  const s = agent.model?.current?.()
  if (!s?.provider || !s?.model) return undefined
  return { provider: s.provider, model: s.model, ...(s.reasoningEffort === undefined ? {} : { reasoningEffort: s.reasoningEffort }) }
}

export async function execute(ctx, request, controller, report) {
  const { parent, script, args, subagentProvider } = request
  const limits = { ...request.limits, discover: canDiscover(ctx, subagentProvider) }
  const { signal } = controller
  const active = new Set()
  // Opaque per-run handles; scripts never see session ids.
  const seeds = new Map()
  let started = 0
  let proc, timer, watchdog, terminal
  const stopped = Promise.withResolvers()
  function stop(stopReason, detail) {
    if (terminal) return
    terminal = { stopReason, agentsStarted: started, value: null, ...detail }
    clearTimeout(timer)
    clearTimeout(watchdog)
    // A kill can race bwrap's fork before its parent-death signal is installed.
    // Own the whole process group so no worker can keep the pipes open.
    if (proc?.pid && proc.exitCode === null && proc.signalCode === null) {
      try { process.kill(-proc.pid, 'SIGKILL') } catch (error) {
        if (error.code !== 'ESRCH') ctx.logger?.warn(`workflow: stop failed: ${error}`)
      }
    }
    controller.abort('workflow settled')
    stopped.resolve()
  }
  const fail = err => stop('error', { error: String(err).slice(0, 4096), errorCode: err?.code ?? 'RUN_FAILED' })
  const cancel = () => stop('cancelled', { error: String(signal.reason), errorCode: 'CANCELLED' })
  function write(message) {
    const line = JSON.stringify(message)
    check(Buffer.byteLength(line) <= maxBytes, 'workflow message too large')
    proc.stdin.write(line + '\n')
  }
  // Child waits may take minutes. Bound script-only time separately, including
  // asynchronous loops and promises that never resolve after a child reply.
  function arm() {
    clearTimeout(watchdog)
    if (!terminal && !active.size) watchdog = setTimeout(() => fail(new Error('workflow script timed out')), 10_000)
  }
  async function child(message, cwd) {
    const { type, seq, prompt, schema, phase, provider, model, fork } = message
    const fields = roundFields(message.round)
    check(seq === started + 1 && seq <= limits.maxTotalAgents && active.size < limits.maxConcurrentAgents)
    check(typeof prompt === 'string' && prompt.length > 0 && typeof message.label === 'string')
    const explicit = message.label.trim()
    const label = explicit || `${request.meta.name} child ${seq}`
    for (const field of [phase, provider, model, fork]) check(field === undefined || typeof field === 'string')
    const discovering = type === 'discover'
    check(!discovering || (limits.discover && schema === undefined && provider === undefined && model === undefined && fork === undefined))
    let seed
    const task = schema ? `${prompt}\n\nReturn ONLY a JSON object matching this schema, without Markdown or commentary:\n${JSON.stringify(schema)}` : prompt
    if (fork !== undefined) {
      check(provider === undefined && model === undefined)
      seed = seeds.get(fork)
      if (!seed) throw new WorkflowError('agent() fork handle is unknown to this run', 'INVALID_ARGUMENT')
    }
    if (schema !== undefined) {
      try { assertObjectJsonSchema(schema) } catch (error) {
        throw new WorkflowError(`agent() schema is outside the supported subset: ${error.message}`, 'UNSUPPORTED_SCHEMA')
      }
    }
    started++
    const agentOptions = {}
    if (provider !== undefined) agentOptions.provider = provider
    if (model !== undefined) agentOptions.model = model
    // Forks continue the discovery transcript, so they stay on the route that wrote it even if the caller switched since.
    if (seed?.route) Object.assign(agentOptions, seed.route)
    const route = discovering ? routeOf(parent) : undefined
    const start = () => ctx.subagents.startActivation({
      parent, signal, cwd, provider: seed ? 'fork' : subagentProvider, delivery: 'caller',
      label,
      prompt: [{ type: 'text', text: task }],
      ...(Object.keys(agentOptions).length ? { agentOptions } : {}),
      ...(seed ? { workflowSeed: seed.data } : {}),
    })
    let run
    try {
      run = await start()
    } catch (error) {
      if (signal.aborted) throw new WorkflowError(`agent() could not start a child: ${error}`, 'AGENT_START')
      if (discovering) { ctx.logger?.warn(`workflow: discovery could not start: ${error?.code ?? 'error'}`); write({ seq, value: null }); return }
      if (!seed) throw new WorkflowError(`agent() could not start a child: ${error}`, 'AGENT_START')
      // The fork was refused; the same reader runs independently on the caller's route instead of ending the run.
      ctx.logger?.warn(`workflow: fork could not start, reading independently: ${error?.code ?? 'error'}`)
      seed = undefined
      for (const key of Object.keys(agentOptions)) delete agentOptions[key]
      try { run = await start() } catch (retry) { throw new WorkflowError(`agent() could not start a child: ${retry}`, 'AGENT_START') }
    }
    const info = { seq, label, labelSource: explicit ? 'explicit' : 'fallback', childId: run.childId, ...fields, ...(phase === undefined ? {} : { phase }), ...(discovering ? { discovery: true } : {}), ...(seed ? { forked: true } : {}) }
    report('agent-start', info)
    let value = null
    try {
      if (signal.aborted) return
      const result = await Promise.race([run.result, stopped.promise])
      if (!terminal) value = outcome(result, schema)
    } catch (error) {
      // A discovery that fails after starting still degrades to null; readers then run independently.
      if (!discovering || signal.aborted) throw new WorkflowError(`child agent run failed: ${error}`, 'AGENT_RESULT')
      ctx.logger?.warn(`workflow: discovery failed: ${error?.code ?? 'error'}`)
    }
    finally {
      report('agent-end', { ...info, outcome: terminal ? 'cancelled' : value === null ? 'failed' : 'completed' })
      await run.dispose()
    }
    // The stored session only becomes readable after teardown; a failed snapshot degrades to null, never to a summary.
    if (discovering && !terminal) value = value === null ? null : await snapshot(run.childId, route)
    if (!terminal) write({ seq, value })
  }
  async function snapshot(childId, route) {
    try {
      const data = await ctx.get('sessionData').open(childId, { mode: 'read', signal })
      // Mirrors the runtime's own seed check in nixos/overlays/dsh-workflows/discovery.patch; failing here keeps a bad seed from becoming a handle.
      if (data.header?.parentSession !== parent.id || data.header?.origin !== 'subagent' || data.seq === 0 || data.persistedEventCount !== data.seq) return null
      const handle = randomUUID()
      // A new discovery supersedes older ones; drop their transcripts.
      seeds.clear()
      seeds.set(handle, { data, route })
      return handle
    } catch (error) {
      if (signal.aborted) throw error
      ctx.logger?.warn(`workflow: discovery snapshot unavailable: ${error?.code ?? 'error'}`)
      return null
    }
  }
  let progressBytes = 0, progressCount = 0
  function receive(message, cwd) {
    switch (message.type) {
      case 'phase': case 'log': {
        const field = message.type === 'phase' ? 'title' : 'message'
        const text = message[field]
        const fields = field === 'title' ? roundFields(message.round) : {}
        check(typeof text === 'string' && (field !== 'title' || text.length > 0))
        progressBytes += Buffer.byteLength(text)
        check(++progressCount <= 4096 && progressBytes <= maxBytes, 'workflow progress limit exceeded')
        report(message.type, { [field]: text, ...fields })
        break
      }
      case 'agent': case 'discover': {
        const task = child(message, cwd).catch(fail).finally(() => { active.delete(task); arm() })
        active.add(task)
        arm()
        break
      }
      case 'error':
        check(typeof message.error === 'string')
        check(message.code === undefined || (typeof message.code === 'string' && /^[A-Z_]{1,48}$/.test(message.code)))
        stop('error', { error: message.error.slice(0, 4096), errorCode: message.code ?? 'RUN_FAILED' })
        break
      case 'result':
        check(Object.hasOwn(message, 'value') && JSON.stringify(message.value).length <= maxBytes)
        stop('completed', { value: message.value })
        break
      default: throw new Error('unknown workflow worker message')
    }
  }
  try {
    if (signal.aborted) cancel()
    else signal.addEventListener('abort', cancel, { once: true })
    signal.throwIfAborted()
    const cwd = await ctx.workingDirectory.ensure(parent, signal)
    signal.throwIfAborted()
    proc = launch()
    const closed = new Promise(resolve => proc.once('close', resolve))
    let buffer = '', stderr = ''
    proc.stderr.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-4096) })
    proc.once('error', fail)
    proc.stdin.on('error', fail)
    proc.stdout.setEncoding('utf8').on('data', chunk => {
      try {
        buffer += chunk
        let end
        while (!terminal && (end = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, end)
          check(Buffer.byteLength(line) <= maxBytes, 'workflow worker message too large')
          // Bound recursion in the host's schema checker and pretty-printer.
          const message = JSON.parse(line)
          checkDepth(message, 128)
          receive(message, cwd)
          buffer = buffer.slice(end + 1)
        }
        check(buffer.length <= maxBytes, 'workflow worker message too large')
      } catch (error) { fail(error) }
    })
    timer = setTimeout(() => fail(new Error('workflow run timed out')), 24 * 60 * 60 * 1000)
    arm()
    try { write({ guest, script, args, limits }) } catch (error) { fail(error) }
    const status = await closed
    if (!terminal) fail(new Error(`workflow worker exited (${status}): ${stderr}`))
  } catch (error) { fail(error) }
  finally {
    signal.removeEventListener('abort', cancel)
    await Promise.allSettled(active)
  }
  return terminal
}
