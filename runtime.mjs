// Adapted from @deepseek-ai/dsh-tool-workflow 0.3.0-rc.5 (DeepSeek, MIT; see engine/LICENSE).
import { createRequire } from 'node:module'
import { randomUUID } from 'node:crypto'
import { availableParallelism } from 'node:os'
import { Script } from 'node:vm'
import { validateMeta, WorkflowError } from './engine/meta.mjs'
import { execute } from './engine/host.mjs'
import { quickOutput, renderQuick, retentionWarning } from './index.mjs'
const { defineTool, ToolContextUnavailableError } = createRequire(import.meta.url)('@deepseek-ai/dsh-tools')
const { appendPluginRecord } = createRequire(import.meta.url)('@deepseek-ai/dsh-session-store')
const maxResultChars = 50_000

const DESCRIPTION = `Run a JavaScript workflow script that orchestrates subagents at scale. Use this for work that fans out across many independent pieces — an audit over many files, a migration, multi-angle research, adversarial verification of findings — where you write the orchestration as a script instead of delegating turn by turn.

Foreground meta:{name,durable:true} uses only const x = await step('label',()=>agent('task',{input:args})); return x. Input is optional or an earlier binding. Requires trusted quick policy. ${retentionWarning} Ordinary JS requires description.

Script-body hooks:
- \`agent(prompt, opts?): Promise<any>\` — run one subagent to completion. Without \`opts.schema\` it resolves to the child's final text; with \`opts.schema\` (an object-rooted JSON Schema using ONLY type/properties/required/additionalProperties/items/enum/const/oneOf) it resolves to the validated object. Resolves \`null\` when the child fails (filter with \`.filter(Boolean)\`). Other opts: \`label\` (display), \`phase\` (progress group), and independent \`provider\`/\`model\` LLM target overrides.
- \`pipeline(items, ...stages): Promise<any[]>\` — run each item through the stages independently with NO barrier between stages (prefer this for multi-stage work). Each stage receives \`(prev, item, index)\`. A stage throw drops that ITEM to \`null\` and skips its remaining stages.
- \`parallel(thunks): Promise<any[]>\` — run zero-argument functions concurrently and await ALL of them (a barrier; use only when a stage genuinely needs every prior result together). A throwing thunk resolves to \`null\`.
- \`phase(title, round?)\` — set the shared phase and optional positive safe integer round (omission clears it). Use \`titles.forEach(title => phase(title))\`; direct \`forEach(phase)\` passes invalid index zero. \`log(message)\` — narrate progress; \`args\` — the tool call's \`args\` input, verbatim.

Misused hooks (bad arguments, unknown options, unsupported schemas, tripped caps) end the whole script instead of producing \`null\`. The script has no filesystem, network, timer, or Node.js APIs; the agents do the work.`

function renderResult(name, agentsStarted, value, maxChars) {
  const rendered = JSON.stringify(value, null, 2);
  const clipped = rendered.length > maxChars ? `${rendered.slice(0, maxChars)}\n… [truncated: ${rendered.length - maxChars} more characters]` : rendered;
  return `workflow "${name}" completed (${agentsStarted} agent${agentsStarted === 1 ? '' : 's'}).\nReturn value:\n${clipped}`;
}

export function installRuntime(ctx, quick) {
  ctx.systemPrompt.section({
    name: 'tool:workflow', order: 2810,
    text: 'Use the workflow tool ONLY when the user explicitly asks for a workflow or for large multi-agent orchestration. For one or two delegations, prefer plain subagent calls.',
    retirement: 'The workflow tool is no longer available. Its instructions no longer apply.',
  })
  ctx.tools.register(defineTool({
    name: 'workflow', host: 'independent', description: DESCRIPTION,
    parameters: {
      script: {
        type: 'string',
        required: true,
        description: 'The plain JavaScript body, not TypeScript and without an `export const meta` statement; top-level await is allowed. '
          + 'End with `return <value>`; the JSON-serializable value is this tool\'s result.',
      },
      meta: {
        type: 'object',
        additionalProperties: true,
        required: true,
        description: 'The workflow identity as plain JSON, not code.',
        properties: {
          name: { type: 'string', required: true, description: 'Short kebab-case workflow name.' },
          description: { type: 'string', description: 'Required for ordinary JavaScript.' },
          durable: { type: 'boolean', description: 'Only true is accepted; omit for ordinary JavaScript.' },
          invocation: { type: 'string', description: 'Optional quick retry key.' },
          whenToUse: { type: 'string', description: 'Optional guidance on when this workflow applies.' },
          phases: {
            type: 'array',
            description: 'Optional phase declarations matched by phase() calls.',
            items: {
              type: 'object',
              additionalProperties: true,
              properties: {
                title: { type: 'string', required: true, description: 'The phase title phase() calls match by exact string.' },
                detail: { type: 'string', description: 'Optional one-line description of the phase.' },
                provider: { type: 'string', description: 'Optional provider override this phase is expected to use.' },
                model: { type: 'string', description: 'Optional model override this phase is expected to use.' },
              },
            },
          },
        },
      },
      args: {
        type: 'object',
        additionalProperties: true,
        description: 'Optional JSON input exposed to the script as the `args` global (wrap a bare list as a field, e.g. {"files": [...]}).',
      },
      run_in_background: {
        type: 'boolean',
        description: 'Run as a background job: return a job id immediately instead of waiting; the return value arrives with the completion notice.',
      },
    },
    output: {
      schema: {
        oneOf: [quickOutput,
          {
            type: 'object',
            additionalProperties: false,
            properties: {
              kind: { type: 'string', required: true, const: 'background' },
              jobId: { type: 'string', required: true },
              runId: { type: 'string', required: true },
            },
          },
          {
            type: 'object',
            additionalProperties: false,
            properties: {
              kind: { type: 'string', required: true, const: 'foreground' },
              runId: { type: 'string', required: true },
              agentsStarted: { type: 'integer', required: true },
              result: { type: 'json', required: true },
            },
          },
        ],
      },
      render: (args, value) => [{
        type: 'text',
        text: value.kind === 'quick' ? renderQuick(value) : value.kind === 'background'
          ? `workflow "${args.meta.name}" started in the background as job ${value.jobId}. Its return value arrives with the completion notice; check on it with job_output, stop it with job_kill.`
          : renderResult(args.meta.name, value.agentsStarted, value.result, maxResultChars),
      }],
    },
    async execute(args, exec) {
      const parent = exec.agent
      if (!parent) throw new ToolContextUnavailableError('workflow requires a calling agent')
      exec.signal.throwIfAborted()
      if (Object.hasOwn(args.meta, 'durable')) {
        if (!quick) throw new Error('durable workflow denied')
        return quick(args, exec)
      }
      const request = { script: args.script, meta: args.meta, args: args.args, parent, callId: exec.rootCallId ?? exec.callId }
      if (args.run_in_background) {
        if (!ctx.jobs) throw new ToolContextUnavailableError('background jobs unavailable')
        let run
        const jobId = ctx.jobs.start({
          kind: 'workflow', label: args.meta.name, owner: parent.id,
          toolCall: { callId: exec.callId, rootCallId: request.callId },
          run(job) {
            run = startWorkflow(ctx, { ...request, job })
            const done = run.result.then(result => {
              if (result.stopReason === 'cancelled') return { status: 'killed' }
              if (result.stopReason === 'error') return { status: 'failed', detail: result.error }
              return {
                status: 'completed', detail: `${result.agentsStarted} agent${result.agentsStarted === 1 ? '' : 's'}`,
                result: renderResult(args.meta.name, result.agentsStarted, result.value, maxResultChars),
              }
            })
            return { done, cancel: run.cancel }
          },
        })
        return { kind: 'background', jobId, runId: run.id }
      }
      const run = startWorkflow(ctx, { ...request, signal: exec.signal })
      const result = await run.result
      exec.signal.throwIfAborted()
      if (result.stopReason !== 'completed') throw new WorkflowError(`workflow run failed: ${result.error}`, result.errorCode)
      return { kind: 'foreground', runId: run.id, agentsStarted: result.agentsStarted, result: result.value }
    },
    presentCall: args => Object.hasOwn(args.meta, 'durable') ? { card: 'generic', title: 'Durable workflow' } :
      { card: 'generic', title: `workflow: ${args.meta.name}`, rawInput: args.script },
    presentResult: () => ({ card: 'generic' }),
  }))
}

export function startWorkflow(ctx, request) {
  const { parent, signal, job, callId, script, maxTotalAgents = 1000, subagentProvider = 'spawn' } = request
  const meta = validateMeta(request.meta)
  if (!Number.isSafeInteger(maxTotalAgents) || maxTotalAgents < 1 || maxTotalAgents > 1000) {
    throw new WorkflowError('maxTotalAgents must be 1..1000', 'INVALID_ARGUMENT')
  }
  if (typeof script !== 'string' || Buffer.byteLength(script) > 4_194_304) throw new WorkflowError('invalid workflow body', 'INVALID_ARGUMENT')
  try { new Script(`(async () => {\n${script}\n})()`) }
  catch (error) { throw new WorkflowError(`workflow script does not parse: ${error}`, 'SCRIPT_PARSE') }
  if (!ctx.subagents.getProvider(subagentProvider)) throw new WorkflowError(`no subagent provider registered for ${subagentProvider}`, 'AGENT_START')
  // 0.4 defaults to eight active children per tree and rejects excess starts
  // rather than queuing them. Keep the legacy FIFO inside the available budget.
  const capacity = ctx.subagents.capacityOf?.(parent)
  const available = capacity ? Math.max(1, capacity.limit - capacity.running) : Infinity
  const limits = {
    maxConcurrentAgents: Math.min(available, 16, Math.max(1, availableParallelism() - 2)),
    maxItemsPerCall: 4096, maxTotalAgents, syncTimeoutMs: 5000,
  }
  const id = randomUUID()
  const controller = new AbortController()
  const cancel = (reason = 'workflow cancelled') => controller.abort(reason)
  const abort = () => cancel('parent step aborted')
  if (signal?.aborted) abort()
  else signal?.addEventListener('abort', abort, { once: true })
  const report = (event, data) => {
    try {
      if (callId) {
        const record = { runId: id, at: Date.now(), ...data }
        // DSH refuses to reopen a log holding unknown event types unless they are ignorable
        // plugin records; it knows only the run-* and agent-* workflow events.
        if (event === 'phase' || event === 'log') appendPluginRecord(parent.session, `plugin:tool-workflow/${event}`, record)
        else parent.session.append(`tool-workflow/${event}`, record)
      }
    } catch (error) { ctx.logger?.warn(`workflow: ${event} record failed: ${error}`) }
    if (!job) return
    try {
      if (event === 'phase') job.updateProgress(data.title)
      const line = { phase: `▸ ${data.title}`, log: data.message, 'agent-start': `agent #${data.seq} ${data.label} started`, 'agent-end': `agent #${data.seq} ${data.outcome}` }[event]
      if (line !== undefined) job.append(`${line}\n`, { channel: 'log' })
    } catch (error) { ctx.logger?.warn(`workflow: ${event} job mirror failed: ${error}`) }
  }
  report('run-start', { callId, name: meta.name, meta, startedAt: Date.now(), ...(job ? { jobId: job.id } : {}) })
  const result = execute(ctx, { ...request, meta, limits, subagentProvider }, controller, report).then(out => {
    signal?.removeEventListener('abort', abort)
    report('run-end', {
      stopReason: out.stopReason, agentsStarted: out.agentsStarted,
      ...(out.stopReason === 'completed' ? { result: renderResult(meta.name, out.agentsStarted, out.value, maxResultChars) } : { error: out.error }),
    })
    return out
  })
  return { id, meta, result, cancel, async dispose() { cancel(); await result } }
}
