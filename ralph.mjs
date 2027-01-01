// Adapted from @deepseek-ai/dsh-tool-ralph 0.3.0-rc.5 (@module).
// Copyright (c) 2026 DeepSeek, MIT; see ralph/LICENSE.
import { createRequire } from 'node:module'
import { DESCRIPTION, RALPH_META, RALPH_SCRIPT } from './ralph/script.mjs'
import { startWorkflow } from './runtime.mjs'

const require = createRequire(import.meta.url)
const { HarnessError } = require('@deepseek-ai/dsh-llm')
const { defineTool, ToolArgsError, ToolContextUnavailableError } = require('@deepseek-ai/dsh-tools')

class RalphError extends HarnessError {
  constructor(message, code) {
    super(message, code)
    this.name = 'RalphError'
  }
}

function resolveConfig(config) {
  const subagentProvider = config.subagentProvider ?? 'spawn'
  const maxRounds = config.maxRounds ?? 256
  const maxHandoffChars = config.maxHandoffChars ?? 16_384
  const maxResultChars = config.maxResultChars ?? 16_384
  if (subagentProvider.length === 0 || subagentProvider !== subagentProvider.trim()) {
    throw new TypeError('subagentProvider must be a non-empty normalized string')
  }
  if (!Number.isSafeInteger(maxRounds) || maxRounds < 1) {
    throw new TypeError('maxRounds must be a positive safe integer')
  }
  if (!Number.isSafeInteger(maxHandoffChars) || maxHandoffChars < 1) {
    throw new TypeError('maxHandoffChars must be a positive safe integer')
  }
  if (!Number.isSafeInteger(maxResultChars) || maxResultChars < 1) {
    throw new TypeError('maxResultChars must be a positive safe integer')
  }
  return { subagentProvider, maxRounds, maxHandoffChars, maxResultChars }
}

/** Resolve one model-selected cap against the deployment ceiling. */
function resolveMaxRounds(requested, ceiling) {
  const value = requested ?? ceiling
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new ToolArgsError(['Ralph maxRounds must be a positive safe integer'])
  }
  if (value > ceiling) {
    throw new ToolArgsError([`Ralph maxRounds ${value} exceeds the deployment ceiling ${ceiling}`])
  }
  return value
}

// 0.4 validates structured output in the shared adapter, not the provider.
function requireFreshProvider(ctx, name) {
  const provider = ctx.subagents.getProvider(name)
  if (provider === undefined) {
    throw new RalphError(`Ralph subagent provider "${name}" is not registered`, 'RALPH_PROVIDER_UNAVAILABLE')
  }
  if (provider.inheritsParentContext !== false) {
    throw new RalphError(`Ralph subagent provider "${name}" inherits parent context; Ralph requires a fresh provider`, 'RALPH_PROVIDER_UNSUPPORTED')
  }
}

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function normalizedText(value) {
  return typeof value === 'string' && value.length > 0 && value === value.trim()
}

function normalizedList(value) {
  return Array.isArray(value) && value.every(normalizedText)
}

/** Defensively decode the fixed script's report across a provider boundary. */
function readReport(value, expectedStatus, maxChars) {
  if (!isRecord(value)
    || Object.keys(value).sort().join(',') !== 'blocker,evidence,nextSteps,status,summary'
    || value['status'] !== expectedStatus
    || !normalizedText(value['summary'])
    || !normalizedList(value['evidence'])
    || !normalizedList(value['nextSteps'])
    || typeof value['blocker'] !== 'string'
    || value['blocker'] !== value['blocker'].trim()) {
    throw new RalphError('Ralph workflow returned a malformed round report', 'RALPH_INVALID_RESULT')
  }
  const report = {
    status: expectedStatus,
    summary: value['summary'],
    evidence: value['evidence'],
    nextSteps: value['nextSteps'],
    blocker: value['blocker'],
  }
  if (expectedStatus === 'continue' && (report.nextSteps.length === 0 || report.blocker !== '')) {
    throw new RalphError('Ralph workflow returned an invalid continuing report', 'RALPH_INVALID_RESULT')
  }
  if (expectedStatus === 'complete'
    && (report.evidence.length === 0 || report.nextSteps.length !== 0 || report.blocker !== '')) {
    throw new RalphError('Ralph workflow returned an invalid completion report', 'RALPH_INVALID_RESULT')
  }
  if (expectedStatus === 'blocked' && !normalizedText(report.blocker)) {
    throw new RalphError('Ralph workflow returned an invalid blocked report', 'RALPH_INVALID_RESULT')
  }
  const chars = JSON.stringify(report).length
  if (chars > maxChars) {
    throw new RalphError(`Ralph workflow returned an oversized handoff (${chars} > ${maxChars})`, 'RALPH_INVALID_RESULT')
  }
  return report
}

/** Defensively decode the fixed script's terminal value. */
function readRunResult(value, maxRounds, maxHandoffChars) {
  const invalid = () => new RalphError('Ralph workflow returned a malformed terminal result', 'RALPH_INVALID_RESULT')
  if (!isRecord(value)) throw invalid()
  const { status, roundsStarted, report, lastReport } = value
  if (!Number.isSafeInteger(roundsStarted) || roundsStarted < 1 || roundsStarted > maxRounds) throw invalid()
  const keys = Object.keys(value).sort().join(',')
  if (status === 'round-failed') {
    if (keys !== 'lastReport,roundsStarted,status') throw invalid()
    if (roundsStarted === 1) {
      if (lastReport !== null) throw invalid()
      return { status, roundsStarted }
    }
    return { status, roundsStarted, lastReport: readReport(lastReport, 'continue', maxHandoffChars) }
  }
  if (keys !== 'report,roundsStarted,status') throw invalid()
  if (status === 'budget-limited') {
    if (roundsStarted !== maxRounds) throw invalid()
  } else if (status !== 'complete' && status !== 'blocked') throw invalid()
  const expected = status === 'budget-limited' ? 'continue' : status
  return { status, roundsStarted, report: readReport(report, expected, maxHandoffChars) }
}

/** A non-clean workflow finish is an error, never a partial Ralph success. */
function stopReasonError(result) {
  switch (result.stopReason) {
    case 'completed':
      return undefined
    case 'cancelled':
      return `Ralph workflow was cancelled${result.error === undefined ? '' : ` (${result.error})`}`
    case 'error':
      return `Ralph workflow failed: ${result.error ?? 'unknown error'}`
    default:
      return `Ralph workflow ended abnormally (${String(result.stopReason)})`
  }
}

/** The cancellation for a workflow the caller cancelled; the tool registry records it as `ABORTED`. */
function ralphAborted(message) {
  return new DOMException(message, 'AbortError')
}

const TRUNCATION_NOTICE = '\n… [truncated]'

/** Bound complete parent-facing text, including its envelope and truncation marker. */
function boundResult(text, maxChars) {
  if (text.length <= maxChars) return text
  if (maxChars <= TRUNCATION_NOTICE.length) return TRUNCATION_NOTICE.slice(0, maxChars)
  return `${text.slice(0, maxChars - TRUNCATION_NOTICE.length)}${TRUNCATION_NOTICE}`
}

/** Render the fixed terminal envelope without presenting self-report as certification. */
function renderResult(result, maxChars) {
  const rounds = `${result.roundsStarted} round${result.roundsStarted === 1 ? '' : 's'}`
  let text
  switch (result.status) {
    case 'complete':
      text = `Ralph worker reported completion after ${rounds}.\nFinal report:\n${JSON.stringify(result.report, null, 2)}`
      break
    case 'blocked':
      text = `Ralph worker reported a blocker after ${rounds}.\nFinal report:\n${JSON.stringify(result.report, null, 2)}`
      break
    case 'budget-limited':
      text = `Ralph reached its ${rounds} limit; the worker reported work remaining.\nFinal report:\n${JSON.stringify(result.report, null, 2)}`
      break
  }
  return boundResult(text, maxChars)
}

/** Canonical Ralph result fields shared by schema inference and rendering. */
const RALPH_OUTPUT_PROPERTIES = {
  runId: { type: 'string', required: true },
  agentsStarted: { type: 'integer', required: true },
  result: { type: 'json', required: true },
}

/** Render an ordinary child failure with the most recent durable handoff. */
function renderRoundFailure(result, maxChars) {
  const header = `Ralph round ${result.roundsStarted} child failed before producing a structured report.`
  const text = result.lastReport === undefined
    ? `${header}\nNo previous handoff was available.`
    : `${header}\nLast successful handoff:\n${JSON.stringify(result.lastReport, null, 2)}`
  return boundResult(text, maxChars)
}

function presentCall(args) {
  return { card: 'generic', title: 'ralph', rawInput: args.objective }
}

function presentResult() {
  return { card: 'generic' }
}

/** Register the fixed Ralph tool and its explicit-ask usage policy. */
export function installRalph(ctx, config = {}) {
  const resolved = resolveConfig(config)
  ctx.systemPrompt.section({
    name: 'tool:ralph',
    order: 2651,
    text: 'Use the ralph tool ONLY when the direct human explicitly asks for a Ralph loop or fresh-agent iterative execution. Each Ralph round starts a fresh child with no conversation seed and uses the shared workspace as durable memory. Completion and blockers are worker reports, not independent evaluation. Use same-session goal tools for ordinary long-running objectives, and plain subagents or workflows for bounded delegation and fan-out.',
    retirement: 'The ralph tool is no longer available. Its guidance no longer applies.',
  })
  ctx.tools.register(defineTool({
    name: 'ralph',
    host: 'independent',
    description: DESCRIPTION,
    parameters: {
      objective: {
        type: 'string',
        required: true,
        description: 'The immutable completion objective for every fresh Ralph round.',
      },
      maxRounds: {
        type: 'number',
        description: 'Optional positive safe-integer round cap, bounded by the deployment ceiling.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: RALPH_OUTPUT_PROPERTIES,
      },
      render: (_args, value) => [{
        type: 'text',
        text: renderResult(value.result, resolved.maxResultChars),
      }],
    },
    async execute(args, exec) {
      const parent = exec.agent
      if (parent === undefined) {
        throw new ToolContextUnavailableError('Ralph tool requires a calling agent (exec.agent was undefined)')
      }
      const objective = typeof args.objective === 'string' ? args.objective.trim() : ''
      if (objective.length === 0) throw new ToolArgsError(['Ralph objective must be a non-empty string'])
      const maxRounds = resolveMaxRounds(args.maxRounds, resolved.maxRounds)
      requireFreshProvider(ctx, resolved.subagentProvider)
      if (exec.signal.aborted) throw ralphAborted('Ralph workflow was cancelled')

      const run = startWorkflow(ctx, {
        script: RALPH_SCRIPT,
        meta: RALPH_META,
        args: { objective, maxRounds, maxHandoffChars: resolved.maxHandoffChars },
        subagentProvider: resolved.subagentProvider,
        maxTotalAgents: maxRounds,
        parent,
        callId: exec.rootCallId ?? exec.callId,
        signal: exec.signal,
      })

      try {
        const settled = await run.result
        if (exec.signal.aborted) throw ralphAborted('Ralph workflow was cancelled')
        const error = stopReasonError(settled)
        if (error !== undefined) throw new RalphError(error, 'RALPH_WORKFLOW_FAILED')
        const value = readRunResult(settled.value, maxRounds, resolved.maxHandoffChars)
        if (value.status === 'round-failed') throw new RalphError(renderRoundFailure(value, resolved.maxResultChars), 'RALPH_ROUND_FAILED')
        return {
          runId: run.id,
          agentsStarted: settled.agentsStarted,
          result: value,
        }
      } finally {
        await run.dispose()
      }
    },
    presentCall,
    presentResult,
  }))
}
