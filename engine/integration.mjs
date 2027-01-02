import { defineTool } from '@deepseek-ai/dsh-tools'
import { durable } from './durable.mjs'
import { digest, id, key, same, requireThat as check } from './checkpoint.mjs'
import { quickRequest } from './quick.mjs'
import { AsyncLocalStorage } from 'node:async_hooks'
import { dispatch, renderQuick } from '../index.mjs'

// Keep saved intent out of model arguments across asynchronous tool guards.
const forwarding = new AsyncLocalStorage()

// The authority object is installed by trusted boot code, never loaded from plan data.
export function trustedWorkflows(ctx, policy) {
  const operator = Symbol(), bridge = Symbol()
  let invoke
  ctx.provide('workflowAuthority', {
    ...policy,
    authorize(actor, action, detail) {
      const origin = actor === operator ? 'operator' : actor === bridge ? 'bridge' : 'agent'
      return policy.authorize(origin, action, detail, origin === 'agent' ? actor : null)
    },
    connect(fn) { invoke = fn },
  })
  return {
    operator: (request, signal) => invoke(request, operator, signal),
    bridge(request) {
      const data = structuredClone(request)
      if (!['deliver','observe'].includes(data.op)) throw new Error('denied')
      return invoke(data, bridge)
    },
  }
}

export function installDurable(ctx, host) {
  let connected = true
  const invoke = durable(ctx, host, () => connected)
  host.connect(invoke)
  ctx.effect(() => () => { connected = false })
  ctx.tools.register(defineTool({
    name: 'durable_workflow', host: 'independent',
    description: 'Start an approved plan by reference, or inspect, resume or stop a durable run. Use opaque IDs only. Pending is not success.',
    parameters: {
      op: { type: 'string', required: true, enum: ['start','status','history','resume','replay','stop','result'] },
      ref: { type: 'string' }, invocation: { type: 'string' }, runId: { type: 'string' },
      attempt: { type: 'string' }, generation: { type: 'integer' }, run_in_background: { type: 'boolean' },
    },
    output: { schema: { type: 'object', properties: {}, additionalProperties: true },
      render: (_, value) => [{ type: 'text', text: value.kind === 'quick' ? renderQuick(value) : JSON.stringify(value) }] },
    presentCall: () => ({ card: 'generic', title: 'Durable workflow' }),
    async execute(args, exec) {
      const parent = exec.agent
      if (!parent || exec.host || ctx.workingDirectory.host?.(parent.session) ||
          !['start','status','history','resume','replay','stop','result'].includes(args.op) ||
          (args.op === 'result' && args.run_in_background) ||
          Object.keys(args).some(k => !['op','ref','invocation','runId','attempt','generation','run_in_background'].includes(k))) return { error: 'denied' }
      const scope = { session: parent.id, workspace: ctx.workingDirectory.get(parent.session) }
      const request = { ...args, scope, input: {} }
      exec.signal.throwIfAborted()
      if (!args.run_in_background) return invoke(request, parent, exec.signal)
      const jobId = ctx.jobs.start({ kind: 'durable-workflow', label: 'Durable workflow', owner: parent.id,
        toolCall: { callId: exec.callId, rootCallId: exec.rootCallId ?? exec.callId },
        run() {
          const controller = new AbortController()
          // Job retrieval cannot recheck the workflow's read grant.
          const done = invoke(request, parent, controller.signal).then(() => ({
            status: controller.signal.aborted ? 'killed' : 'completed',
            result: 'Use an authorized foreground lookup for the workflow outcome.',
          }))
          return { done, cancel: () => controller.abort() }
        } })
      return { jobId }
    },
  }))
  function identity(exec) {
    const parent = exec.agent
    check(connected && parent && ctx.agents.get(parent.id) === parent && !exec.host && !ctx.workingDirectory.host?.(parent.session))
    return { scope: { session: parent.id, workspace: ctx.workingDirectory.get(parent.session) }, callId: exec.callId ?? null }
  }
  async function launch(input, exec) {
    const current = identity(exec), delivery = forwarding.getStore()
    if (delivery) check(delivery.host === host && same(current, delivery.identity) && same(input, delivery.input))
    const value = await invoke({ op: 'quick', ...current, launch: input, passive: delivery?.passive ?? false }, exec.agent, exec.signal, delivery)
    if (value.error) throw new Error(value.error)
    return value
  }
  function forward(args, exec) {
    const saved = host.quick?.saved
    if (!saved && !Object.hasOwn(host, 'savedFresh')) return
    try {
      const origin = identity(exec)
      const call = { ...origin, args: { args: {}, ...args }, profile: host.profile }
      id(call.callId)
      const fresh = host.savedFresh(structuredClone(call))
      check(fresh === true || (fresh === false && saved))
      if (!saved) return
      const original = structuredClone(saved.lookup(structuredClone(call)))
      if (fresh) check(original === null)
      else check(same(original.call, call) && original.input.meta.durable === true &&
        original.input.meta.name === args.name && same(original.input.args ?? {}, args.args ?? {}))
      return { original: original?.input, async run(input) {
        try {
          check(same(origin, identity(exec)))
          const q = JSON.parse(key({ op: 'quick', ...origin, launch: input, passive: !fresh }))
          const proof = digest({ call, input })
          if (fresh) {
            quickRequest(q, host)
            check(saved.retain(structuredClone({ call, input })) === true)
          } else {
            check((await invoke(q, exec.agent, exec.signal, { proof, verifyOnly: true })).verified)
            check(same(origin, identity(exec)))
          }
          return forwarding.run({ host, identity: origin, input, passive: !fresh, proof }, dispatch,
            ctx, exec.agent, exec.signal, 'workflow', input, origin.callId, exec.toolStep)
        } catch { throw new Error('durable forwarding denied') }
      } }
    } catch { throw new Error('durable forwarding denied') }
  }
  return { launch, forward }
}
