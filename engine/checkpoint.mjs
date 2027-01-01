import { createRequire } from 'node:module'
import { createHash } from 'node:crypto'
import { isAbsolute } from 'node:path'
import { closeSync, existsSync, openSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { assertObjectJsonSchema, validateJsonSchemaValue } from '@deepseek-ai/dsh-tools'

export class Refusal extends Error {}
export function requireThat(ok, code = 'denied') {
  if (!ok) throw new Refusal(code)
}
export function count(n, min = 0) {
  requireThat(Number.isSafeInteger(n) && n >= min, 'invalid integer')
  return n
}
export function id(s) {
  requireThat(typeof s === 'string' && s.length && s.length <= 4096, 'invalid identity')
  return s
}
export const object = v => v !== null && typeof v === 'object' && !Array.isArray(v)
// Only JSON data enters a binding. Reject sparse arrays and implicit conversions.
export function key(v, depth = 0) {
  requireThat(depth < 100, 'too deep')
  if (Array.isArray(v)) return '[' + Array.from(v, x => key(x, depth + 1)).join(',') + ']'
  if (object(v)) {
    requireThat([null, Object.prototype].includes(Object.getPrototypeOf(v)))
    return '{' + Object.keys(v).sort().map(k => JSON.stringify(k) + ':' + key(v[k], depth + 1)).join(',') + '}'
  }
  requireThat(v === null || ['boolean', 'string'].includes(typeof v) || Number.isSafeInteger(v), 'unsupported JSON value')
  return JSON.stringify(v)
}
export const digest = value => createHash('sha256').update(key(value)).digest('hex')
export const same = (a, b) => key(a) === key(b)
export function valid(schema, value) {
  try { key(value); return object(value) && !validateJsonSchemaValue(schema, value).length } catch { return false }
}
export function checkPlan(plan) {
  id(plan.ref)
  assertObjectJsonSchema(plan.input)
  requireThat(Array.isArray(plan.stages) && plan.stages.length)
  for (const stage of plan.stages) {
    assertObjectJsonSchema(stage.output)
    id(stage.criteria)
    if (stage.wait) {
      id(stage.wait.source); id(stage.wait.correlation); assertObjectJsonSchema(stage.wait.schema)
    }
    if (stage.effect) {
      for (const k of ['key', 'operation', 'target']) id(stage.effect[k])
    } else id(stage.prompt)
    for (const path of stage.fields) requireThat(Array.isArray(path) && path.length && path.every(id))
    for (const role of ['produce', 'validate', 'send']) count(stage.limits[role], 1)
  }
}

const opened = new WeakSet()

// One protected profile snapshot keeps admission, evidence and ownership in one transaction.
// ponytail: intended for small local profiles; normalize tables before scaling history.
export function transaction(host, change) {
  requireThat(host.protectedState() === true && isAbsolute(host.file))
  const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite')
  const fresh = !existsSync(host.file)
  if (fresh) {
    requireThat(!opened.has(host) && host.initialize === true, 'missing state')
    id(host.profile)
    closeSync(openSync(host.file, 'wx', 0o600))
  }
  opened.add(host)
  const db = new DatabaseSync(pathToFileURL(host.file).href + '?mode=rw')
  try {
    db.exec('PRAGMA busy_timeout=5000; BEGIN IMMEDIATE')
    const version = db.prepare('PRAGMA user_version').get().user_version
    if (!version && fresh && !db.prepare('SELECT 1 FROM sqlite_schema').get()) {
      db.exec('CREATE TABLE checkpoint (id INTEGER PRIMARY KEY, body TEXT NOT NULL); PRAGMA user_version=1')
      db.prepare('INSERT INTO checkpoint VALUES(1,?)').run(key({ profile: id(host.profile), plans: [], runs: [], effects: [], objectives: [], rejected: [] }))
      // A refused first command must not roll back provisioning.
      db.exec('COMMIT; BEGIN IMMEDIATE')
    } else requireThat(version === 1 || version === 2, 'incompatible state')
    const before = db.prepare('SELECT body FROM checkpoint WHERE id=1').get().body
    const state = JSON.parse(before)
    requireThat(state.profile === host.profile && ['plans','runs','effects','objectives','rejected'].every(k => Array.isArray(state[k])) && key(state) === before, 'incompatible state')
    try {
      const sends = new Map()
      for (const o of state.objectives) {
        count(o.generation, 1); count(o.episode, 1); count(o.spent)
        requireThat(o.spent <= count(o.budget, 1) && typeof o.enabled === 'boolean')
        const admissions = state.runs.filter(r => !r.replay && r.space === o.space)
        requireThat(admissions.length === o.spent && admissions.every((r, i) =>
          r.objective === id(o.name) && same(r.scope, o.scope) && same(r.plan, o.plan) &&
          same(r.input, o.input) && same(r.name, ['correction', o.space, i + 1])))
        if (o.current !== null) requireThat(admissions.at(-1)?.runId === id(o.current))
      }
      for (const r of state.runs) {
        id(r.runId); id(r.space); count(r.generation, 1); count(r.revision); count(r.index)
        requireThat(typeof r.held === 'boolean' && Array.isArray(r.attempts) && Array.isArray(r.deliveries) && Array.isArray(r.outputs))
        requireThat(r.attempts.filter(a => a.live).length <= 1 && (!Object.hasOwn(r, 'owner') || id(r.owner)))
        if (r.quick) {
          requireThat(version === 2 && same(r.quick.args, r.input) && !r.objective)
          requireThat(count(r.quick.selected) < r.plan.stages.length && r.plan.stages.every(stage => stage.safe === true && !stage.effect && !stage.wait))
          if (r.replay) requireThat(state.runs.some(p => p.runId === r.replay.source && same(p.scope, r.scope) && same(p.quick, r.quick) && same(p.plan, r.plan)))
          else requireThat(['quick-host','quick-key'].includes(r.name[0]))
        } else requireThat(state.plans.some(p => same(p.scope, r.scope) && same(p.plan, r.plan)))
        requireThat(r.index <= r.plan.stages.length && (r.index < r.plan.stages.length || r.end === 'completed'))
        if (r.name[0] === 'correction' || Object.hasOwn(r, 'objective')) {
          const o = state.objectives.find(o => o.name === id(r.objective) && same(o.scope, r.scope))
          requireThat(o && r.name[0] === 'correction' && r.name[1] === r.space && same(r.plan, o.plan))
          if (!r.end || r.attempts.some(a => a.live) || state.effects.some(e => e.runId === r.runId && e.send && !e.receipt)) {
            requireThat(o.current === r.runId && o.space === r.space)
          }
        }
        if (r.unused) requireThat(r.attempts.some(a => a.id === r.unused && !a.live && a.index === r.index && a.revision === r.revision))
        for (const a of r.attempts) {
          const stage = r.plan.stages[count(a.index)]
          requireThat(stage && id(a.session) === r.scope.session && count(a.generation, 1) <= r.generation && count(a.revision) <= r.revision)
          requireThat(typeof a.live === 'boolean' && typeof a.started === 'boolean' && id(a.outcome) && a.live === (a.outcome === 'reserved'))
          requireThat(!a.live || (a.index === r.index && Array.isArray(a.fields)))
          requireThat(Array.isArray(a.claims) && a.claims.every(c => id(c.k) && count(c.n, 1)))
          requireThat(id(a.id) && (a.role === 'validate' ? id(a.evidence) && id(a.producer) : a.role === (stage.effect ? 'send' : 'produce')))
          if (a.role === 'send') sends.set(key([r.space, stage.effect.key]), { a, r })
        }
      }
      for (const e of state.effects) {
        const k = key([id(e.space), id(e.key)])
        const { a, r } = sends.get(k)
        requireThat(e.runId === r.runId && object(e.request) && same(e.request, a.request))
        requireThat(e.send === a.id || (e.send === null && (a.undelivered === true || (!a.started && a.outcome === 'unused')) && !Object.hasOwn(e, 'receipt')))
        requireThat(Object.hasOwn(e, 'receipt') === Object.hasOwn(e, 'result') && (!Object.hasOwn(e, 'receipt') || object(e.receipt)))
        requireThat(!['produced', 'invalid stage output', 'rejected'].includes(a.outcome) || object(e.receipt))
        sends.delete(k)
      }
      requireThat(!sends.size)
    } catch { throw new Refusal('incompatible state') }
    const result = change(state)
    const after = key(state)
    if (version !== 2 && state.runs.some(r => r.quick)) db.exec('PRAGMA user_version=2')
    if (after !== before) db.prepare('UPDATE checkpoint SET body=? WHERE id=1').run(after)
    db.exec('COMMIT')
    return result
  } finally { db.close() }
}
