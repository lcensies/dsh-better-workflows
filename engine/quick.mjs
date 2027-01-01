import { existsSync } from 'node:fs'
import { count, id, key, object, requireThat as check } from './checkpoint.mjs'
import { validateMeta } from './meta.mjs'

const reserved = new Set(('args step agent input arguments await break case catch class const continue debugger default delete do else enum eval export extends false finally for function if implements import in instanceof interface let new null package private protected public return static super switch this throw true try typeof var void while with yield').split(' '))

// Tokenize at the cursor. In particular, never accept a keyword prefix of a local.
export function parseSteps(script, limit) {
  count(limit, 1)
  check(typeof script === 'string' && Buffer.byteLength(script) <= 4_194_304)
  const tokens = /\s*([A-Za-z_$][A-Za-z0-9_$]*|=>|[=(),;{}:]|"(?:[^"\\\x00-\x1f]|\\.)*"|'(?:[^'\\\x00-\x1f]|\\.)*'|$)/y
  function next() {
    const match = tokens.exec(script)
    check(match)
    return match[1]
  }
  let token = next()
  function take(expected) {
    if (token !== expected) return false
    token = next()
    return true
  }
  function need(...words) { for (const word of words) check(take(word)) }
  function local() {
    const name = token
    check(/^[A-Za-z_$]/.test(name) && !reserved.has(name))
    token = next()
    return name
  }
  function literal() {
    const raw = token
    check(raw[0] === '"' || raw[0] === "'")
    token = next()
    const json = raw[0] === '"' ? raw : '"' + raw.slice(1, -1).replace(/\\.|"/g,
      part => part === "\\'" ? "'" : part === '"' ? '\\"' : part) + '"'
    return id(JSON.parse(json))
  }
  const locals = new Map(), labels = new Set(), stages = []
  function reference() {
    const index = locals.get(local())
    check(index !== undefined)
    return index
  }
  while (!take('return')) {
    check(stages.length < limit)
    const name = take('const') ? local() : null
    if (name) { check(!locals.has(name)); need('=') }
    need('await', 'step', '(')
    const label = literal()
    check(!labels.has(label)); labels.add(label)
    need(',', '(', ')', '=>', 'agent', '(')
    const prompt = literal()
    let input = null
    if (take(',')) {
      need('{', 'input', ':')
      input = take('args') ? 'args' : reference()
      need('}')
    }
    need(')', ')'); take(';')
    if (name) locals.set(name, stages.length)
    stages.push(Object.freeze({ label, prompt, input }))
  }
  const selected = reference()
  take(';'); check(token === '')
  return Object.freeze({ stages: Object.freeze(stages), selected })
}

export function quickRequest(q, host) {
  const policy = host.quick
  const { script, meta, args = {}, run_in_background = false } = q.launch
  check(object(meta) && meta.durable === true && run_in_background === false && object(args))
  check(Object.keys(q.launch).every(k => ['script','meta','args','run_in_background'].includes(k)))
  const { durable, invocation, ...presentation } = meta
  check(!Object.hasOwn(meta, 'phases'))
  validateMeta({ description: 'quick', ...presentation })
  const name = invocation === undefined ? ['quick-host', id(q.callId)] : ['quick-key', id(invocation)]
  // A retained v1 binding may exceed today's ceiling. With no store there can be no retry.
  const limit = existsSync(host.file) ? Number.MAX_SAFE_INTEGER : policy?.maxStages
  const binding = { name: meta.name, ...parseSteps(script, limit), args }
  if (binding.stages.some(stage => stage.input === 'args')) key([args], 5)
  q.launch.args = args
  check(policy?.classify(structuredClone(q)) === true)
  return { name, binding }
}

export function quickPlan(binding, policy, ref) {
  check(binding.stages.length <= count(policy.maxStages, 1))
  const output = { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false }
  const stages = binding.stages.map(({ label, prompt, input }) => ({
    label, prompt, output, safe: true, criteria: id(policy.criteria), limits: { produce: 2, validate: 2, send: 1 },
    fields: input === null ? [] : input === 'args' ? [['input']] : [['outputs', String(input), 'text']],
  }))
  return { ref, input: { type: 'object' }, stages }
}
