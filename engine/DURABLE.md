# Durable workflows on DSH 0.4.0-rc.2

This is opt-in. The ordinary Cordis patch alone does **not** enable control. Use Node 24 with `node:sqlite` and the package's main entry in a trusted, local Cordis bootstrap. The 0.2 index-only package remains JS-only. No scheduler, network listener or database is started by installation.

## Trust boundary

Run the host under a separate security principal from model-executed code. Keep the bootstrap, module search paths, authority callbacks and the whole profile directory (including rollback journals, backups and any raw child histories) inaccessible to model tools, shell commands and unapproved readers. Do not mount them into an agent workspace. Use a protected, persistent, local SQLite filesystem; a mode-0600 file under a shared UID is **not** sufficient. Deny direct transcript access, child control, tool injection, network and publication privileges to producers and validators. A fresh spawn is not by itself a sandbox. If these conditions cannot be established, leave the authority unregistered. Do not infer consent from session IDs, local origin, agent assertions or a model-writable configuration file.

`trustedWorkflows(ctx, policy)` provides the optional Cordis service and returns two private capabilities. Retain them only in trusted boot code. Authenticate operators and bridge sources independently **before** calling them. Never expose a generic relay, raw requests, private logs, or those capabilities to tools. Binding an approved plan in administrator-controlled boot code is itself an operator decision. A human control UI must authenticate separately. The agent has only `durable_workflow` with opaque references and `{}` start input. Use operator calls for private inputs, not tool arguments: DSH may retain raw tool calls outside this plugin.

## Minimal integration

The following function installs into a host with agents, local workingDirectory, tools, systemPrompt, sandboxPolicy, jobs and spawn subagents already provided. Call once per profile, **instead** of loading the plugin twice. `security` is the enforcing site's synchronous authority (not agent configuration). No live service or credential is needed for the offline exercise below.

```js
import * as workflows from 'dsh-workflows'

export async function install(ctx, security, scope, file, initialize = false) {
  const api = workflows.trustedWorkflows(ctx, {
    file, initialize, profile: 'review',
    protectedState: () => security.isolated(file) === true,
    retention: (scope, role) => security.childRetention(scope, role),
    required: () => [['model:review', 1]],
    canonical: name => name === 'model:review' ? name : null,
    limit: name => name === 'model:review' ? 1 : 0,
    authorize(origin, action, { q, data }, actor) {
      if (q.scope.session !== scope.session || q.scope.workspace !== scope.workspace) return false
      if (!security.permitted(origin, action, q, data, actor)) return false
      if (action === 'activate') return data.role !== 'send' && security.approvedNow(data) === true
      if (origin === 'operator') return ['approve','read','start','status','resume','stop','history'].includes(action)
      if (origin === 'bridge') return action === 'deliver' && q.source === 'ci' && q.index === 1
      return actor === ctx.agents.get(scope.session) && ['read','start','status','resume'].includes(action)
    },
  })
  await ctx.plugin(workflows)
  const output = { type: 'object', properties: { n: { type: 'integer' } }, required: ['n'], additionalProperties: false }
  const stage = { prompt: 'Return n=1.', output, fields: [], safe: true,
    criteria: 'Pass exactly when n is 1.', limits: { produce: 2, validate: 2, send: 1 } }
  const plan = { ref: 'review:v1', input: { type: 'object' }, stages: [stage,
    { ...stage, fields: [['outputs','0','n'], ['event','n']],
      wait: { source: 'ci', correlation: 'build', schema: output } }] }
  const approval = await api.operator({ op: 'approve', scope, ref: plan.ref, plan })
  if (!approval.approved) throw Error('durable setup refused')
  return api
}
```

`scope = { session: parent.id, workspace: ctx.workingDirectory.get(parent.session) }`. Provision the directory separately. Use `initialize: true` only for first creation, then false on every reopen. One stable file and one canonical resource policy per profile across all sessions. Keep that file on rollback. Unknown versions, missing files on reopen and unproven isolation must not be reset. SQLite serializes short synchronous transitions. Keep authority functions deterministic and local; never call back into the engine under a transaction. The snapshot is suitable for small profiles, not distributed scheduling.

Call `durable_workflow({op:'start',ref:'review:v1',invocation:'build-17'})` through the DSH tool registry. Persist the invocation ID **before** calling; retrying start returns the existing mapping. After the first independent pass the result is pending. From the authenticated CI handler:

```js
const ack = await api.bridge({ op: 'deliver', scope, runId, index: 1,
  source: 'ci', correlation: 'build', delivery: 'build-17-result', payload: { n: 1 } })
if (ack.wake) await api.operator({ op: 'resume', scope, runId, wake: ack.wake })
```

A bridge grant records data only. Only the first acknowledgement carries a `wake` binding. The separately authorized operator call checks the wait index, source and delivery and cannot retry a started producer or advance a later wait. Never grant the bridge operator access. Retry early refusal after registration. Exact duplicates acknowledge without scheduling work; use the same delivery ID on retries. After a lost wakeup, hold or failed attempt, independently inspect status and authorize ordinary `resume` for the pending run. Status/history are passive.

Jobs (`run_in_background:true`) retain only a neutral notice. Job completion does not mean run success. Repeat the same start or replay in the foreground with the original invocation ID to retrieve its mapping, then use `status` by run ID. An owning foreground abort or job kill stops its generation; after suspension use `stop` with the observed generation. `single:true` on operator execution yields after one accepted stage. Run `node --test test/durable.test.mjs` in the source package beside the pinned host dependencies for a complete offline example including real Cordis registration and synthetic child transport.

## Quick foreground steps

**Before exposing the tool:** the parent may retain even rejected calls. Only transcript-safe scripts, metadata (including keys), saved definitions and arguments may enter this route. Protecting children does not sanitize ingress. Never use an invocation key as a secret.

For an offline run with real Cordis registration and synthetic children, run `node --test test/quick.test.mjs` with the pinned dependencies. For a trusted site, add the following property to the policy in `install` above. The existing profile, resource, storage, parent and retention checks still apply. The site must enforce zero external effects (including no writes, tools or network) **for both roles**, not just instruct a model to avoid them. No per-launch registration or operator token is needed.

```js
quick: {
  maxStages: 3,
  criteria: 'v1: Pass only an accurate, complete response to the task given the inputs. Report defects honestly.',
  classify: q => security.transcriptSafe(q) === true,
  approve: detail => security.effectFreeSpawn(detail) === true && security.approvedNow(detail) === true,
  release: detail => security.publicResult(detail) === true,
},
```

In the same example replace the final agent return in `authorize` with the following (keep the preceding `security.permitted` and `activate` checks):

```js
if (actor !== ctx.agents.get(scope.session)) return false
if (action === 'export' || action === 'disclose') {
  return data.run.quick != null && data.request.destination === 'tool/transcript' &&
    security.publicFlow(action, q, data) === true
}
return ['read','start','status','resume','quick','result'].includes(action)
```

These synchronous site checks must independently verify the full classified request (`q.launch`), the exact plan and binding (`detail.run.plan`, `detail.run.quick`, including args, edges and selected position), and current isolation and admission for `role` plan, produce or validate. `sideEffects:false` is a requirement, not proof. For release check the exact `detail.request.text`, operation and destination against **all** contributing data. `export` checks the whole flow; `disclose` checks each selected path and upstream dependency, including derived and manual content. If any fact is unknown deny it. Never authorize by matching the final string alone.

```js
workflow({meta:{name:'implement', durable:true}, script:`
  const spec = await step('spec', () => agent('Изучи требования'));
  const code = await step('implement', () => agent('Реализуй', {input:spec}));
  await step('review', () => agent('Проверь реализацию', {input:code}));
  return code`})
```

This notation produces text, not workspace edits. Use unique labels, optional semicolons, JSON escapes and single or double quotes. Bind strict async ASCII identifiers except `args`, `step`, `agent`, `input`. Use no input, `{input:args}` (caller object, default `{}`), or a prior binding. Body cap 4 MiB; nonempty labels and prompts up to 4096 UTF-16 units. No phases, background launch, overrides or general JS. Omit `durable` for ordinary JS with description. Each producer returns only `{"text":"..."}`. An independent checker returns `{"pass":true}` or rejects; an accurate negative review can pass. Set stricter criteria if favorable review is required. Each role has two attempts per stage; missing checks require targeted recovery, not rerolling rejected evidence.

Retain the initiating profile, workspace, session, original request and unique `callId` **before** dispatch. Redeliver that unchanged call after reply loss, or supply `meta.invocation:'build-17'` from the first launch and repeat it across calls (exact 1–4096 UTF-16 units). Fresh IDs start separate runs. Retries are passive even after policy changes. Formatting and valid local renames do not change the chain. For pending `runId`, use `durable_workflow({op:'resume',runId})` then `durable_workflow({op:'result',runId})` in foreground. Result is passive and repeatable on the original only. In `{kind:'quick',runId,result}`, strings including empty strings are released text; objects are control state. Completed with `withheld:true` means delivery lacked permission, not execution failure. Status/history remain masked. First quick commit upgrades the profile to version 2; retain it and use a compatible reader, never downgrade or reset.

Saved forwarding is optional. Before enabling it, install synchronous `savedFresh(call)` on the **top-level trusted policy**, independent of `quick`. Keep it installed across restarts even if quick execution or its adapter is revoked. `call` contains profile, initiating scope, callId and outer saved arguments. Use the host's durable delivery history to attest `true` exclusively for a first delivery, `false` for a retry, and neither for uncertainty. A missing resolved record is never proof of freshness. If this guard cannot be maintained, block saved deliveries at host ingress: an ordinary-only installation has no delivery history.

Set `quick.saved` to an adapter with synchronous `lookup(call)` and `retain({call,input})`. Return `null` for no record or the authenticated original record on redelivery. Atomically retain the exact resolved workflow input with that identity before dispatch, returning true only on exclusive success. Missing or inconsistent retry evidence refuses before name resolution. No changes to saved storage are needed.

## Extending the policy

All calls use JSON data (numbers restricted to safe integers; encode other exact values as strings). Reject ambiguous/raw duplicate keys and lossy numeric conversions in external parsers. Store approved immutable plans without secrets. `authorize` must return literal true for the operation and independently for `read` (except bridge ingestion), and for `activate` on **each** submission. Check the actor, parent, live policy, tool guards, required approvals, allowed fields, role and resolved request; no implicit approval is supplied by the plugin. Return `protected` or `suppressed` from `retention` only for verified two-way protection including child prompts, errors, model output and catalog history. No raw transcript operation is provided. A policy failure leaves work pending. Resource `claims` are per role (`produce`, `validate`, `send`), arrays of `[canonicalName, positiveUnits]`. `required(stage,role)` must derive every mandatory resource including VM, model, CPU and workspace, or throw. Use `[]` only for verified claim-free work. Limits are cooperative; `capacityOf` also applies.

* A stage selects only explicit path arrays under `input`, `event` and `outputs` (zero-based string indices). Every stage has a fixed criteria revision in its immutable definition and a fresh independent checker returning `{pass:boolean}`. Use a prior checked proposal stage before an effect. Only mark side-effect-free stages `safe:true`. `replay` takes a fresh invocation, source runId and exact history attempt ID; it cannot send or promote results.
* A managed stage replaces `prompt` with `effect:{key,operation,target}`. `args` is the selected fields array. Supply `send({send,request},signal)` only for a trusted adapter that binds the exact operation, destination and ordered arguments to **one** submission. Require `export` for that exact request and `disclose` for every contributing path, including upstream fields, nested values, manual input and derived content. Inspect `data.run`, `data.path` and `data.stage` (the zero-based stage selecting the path, identifying the wait for `event`); deny unclassified or unprovable flows. Do not allow arbitrary transformations at the adapter. Only a verified positive acknowledgement may return `{send,request,receipt,result}` (receipt is an object). Never forward child assertions as acknowledgements. Optional `cost(attemptId)` returns measured `{value,unit}` from trusted accounting, not child text. History uses decimal strings and source units, or `unknown`.
* All operator controls take `scope,runId,generation`. `take` and `return` fence previous owners. `submit` takes the observed `revision`, object `value` and, for publication, the exact `receipt`. Replacing a candidate requires the latest revision. `retry` targets that revision and failed validator `attempt` from history. After acceptance resume separately. A verified terminal failure uses `fail`, not a retry. `reconcile` requires externally verified `send,request` and either a matching `receipt` with optional result or proof `excluded:true,impossible:true` that the old sender cannot submit and no prior request succeeded or can land. Negative lookup, timeout and bare caller flags are not proof. Verify these facts independently in `authorize` against the protected transport ledger.
* After owner loss, `recover` requires exact `reservation,ownerGeneration`, verified `excluded,startsClosed,childrenStopped` all true, optional proven `stopTime` in epoch ms and `notSubmitted:true` only with affirmative proof. For a controller without a live reservation use `exclude` with observed `controller` and `excluded:true`; disputed unused admission additionally needs `notSubmitted:true`. A supervisor may do this in the originating scope without a live parent. Never treat silence as termination. A failed startup or teardown can require explicit recovery.
* `configure` takes `name,source,budget,ref,input`. Use `objective` by name for generation, sample nonce, remaining accounting and current ID. `toggle` requires generation and enabled boolean. A separately granted sampler obtains the current nonce **before measuring**. `observe` carries `name,source,generation,sample,revision,drift` and optional data. Validate measurement provenance and ordering at the bridge. `admit` with name, generation and revision consumes eligible drift atomically, then `resume` its `current` ID. After settlement obtain a new nonce. No timer is installed. Disputed convergence cannot refresh a budget; an earlier undisputed separator survives until consumed.
* `compare` takes `cohort,base,candidate`. Provide `inventory(scope,cohort)` returning a trusted atomic snapshot `{complete,cases,trials}`. Cases `{id,input,expected}` must be independently fixed before recording. Trials `{case,trial,definition,input,verified,output}` use the SHA-256 hex of canonical plan JSON (sorted object keys); set `verified` only after independent attribution and integrity checks. `error:true` means unusable; `violation:true` independently proves malformed output. `complete:true` attests to all eligible recordings and all cases, not a caller selection. `evidence` must independently authorize every read. Results use case indices, not raw records. Every release rescores, never auto-installs changes.
