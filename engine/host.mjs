// Adapted from @deepseek-ai/dsh-workflow-ptc 0.3.0-rc.5 host.ts (DeepSeek, MIT; see LICENSE).
import { spawn } from 'node:child_process'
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

export async function execute(ctx, request, controller, report) {
  const { parent, script, args, limits, subagentProvider } = request
  const { signal } = controller
  const active = new Set()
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
    const { seq, prompt, schema, label, phase, provider, model } = message
    check(seq === started + 1 && seq <= limits.maxTotalAgents && active.size < limits.maxConcurrentAgents)
    check(typeof prompt === 'string' && prompt.length > 0 && typeof label === 'string')
    for (const field of [phase, provider, model]) check(field === undefined || typeof field === 'string')
    if (schema !== undefined) {
      try { assertObjectJsonSchema(schema) } catch (error) {
        throw new WorkflowError(`agent() schema is outside the supported subset: ${error.message}`, 'UNSUPPORTED_SCHEMA')
      }
    }
    started++
    const agentOptions = {}
    if (provider !== undefined) agentOptions.provider = provider
    if (model !== undefined) agentOptions.model = model
    const task = schema ? `${prompt}\n\nReturn ONLY a JSON object matching this schema, without Markdown or commentary:\n${JSON.stringify(schema)}` : prompt
    let run
    try {
      run = await ctx.subagents.startActivation({
        parent, signal, cwd, provider: subagentProvider, delivery: 'caller',
        label: label.trim() || `${request.meta.name} child ${seq}`,
        prompt: [{ type: 'text', text: task }],
        ...(Object.keys(agentOptions).length ? { agentOptions } : {}),
      })
    } catch (error) { throw new WorkflowError(`agent() could not start a child: ${error}`, 'AGENT_START') }
    const info = { seq, label, childId: run.childId, ...(phase === undefined ? {} : { phase }) }
    report('agent-start', info)
    let value = null
    try {
      if (signal.aborted) return
      const result = await Promise.race([run.result, stopped.promise])
      if (!terminal) value = outcome(result, schema)
    } catch (error) { throw new WorkflowError(`child agent run failed: ${error}`, 'AGENT_RESULT') }
    finally {
      report('agent-end', { ...info, outcome: terminal ? 'cancelled' : value === null ? 'failed' : 'completed' })
      await run.dispose()
    }
    if (!terminal) write({ seq, value })
  }
  let progressBytes = 0, progressCount = 0
  function receive(message, cwd) {
    switch (message.type) {
      case 'phase': case 'log': {
        const field = message.type === 'phase' ? 'title' : 'message'
        const text = message[field]
        check(typeof text === 'string' && (field !== 'title' || text.length > 0))
        progressBytes += Buffer.byteLength(text)
        check(++progressCount <= 4096 && progressBytes <= maxBytes, 'workflow progress limit exceeded')
        report(message.type, { [field]: text })
        break
      }
      case 'agent': {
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
