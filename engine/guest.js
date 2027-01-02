// Adapted from @deepseek-ai/dsh-workflow and dsh-workflow-ptc 0.3.0-rc.5 (DeepSeek, MIT; see LICENSE).
// Evaluated only by worker.mjs in the private process. The bridge exchanges JSON strings.
((send, input) => {
class WorkflowError extends Error {
  constructor(message, code, options) {
    super(message, options)
    this.name = 'WorkflowError'
    this.code = code
  }
}
class MaterializeError extends Error {
  path;
  reason;
  constructor(path, reason){
    super(`${path}: ${reason}`), this.path = path, this.reason = reason;
    this.name = 'MaterializeError';
  }
}
function renderThrown(error) {
  try {
    const stack = error?.stack;
    if (typeof stack === 'string' && stack.length > 0) return stack;
    const message = error?.message;
    if (typeof message === 'string' && message.length > 0) return message;
    return String(error);
  } catch  {
    return '[unrenderable thrown value]';
  }
}
function hasPlainPrototype(value) {
  const proto = Object.getPrototypeOf(value);
  if (proto === null) return true;
  return Object.getPrototypeOf(proto) === null;
}
function materializeFromRealm(value, root = 'value') {
  if (value === undefined) return undefined;
  try {
    return materialize(value, root, new Set());
  } catch (error) {
    if (error instanceof MaterializeError) throw error;
    throw new MaterializeError(root, `reading the value threw: ${renderThrown(error)}`);
  }
}
function materialize(value, path, seen) {
  switch(typeof value){
    case 'boolean':
    case 'string':
      return value;
    case 'number':
      {
        if (!Number.isFinite(value)) throw new MaterializeError(path, 'non-finite numbers are not JSON data');
        return value;
      }
    case 'bigint':
      throw new MaterializeError(path, 'bigints are not JSON data');
    case 'function':
      throw new MaterializeError(path, 'functions are not plain JSON data');
    case 'symbol':
      throw new MaterializeError(path, 'symbols are not plain JSON data');
    case 'undefined':
      throw new MaterializeError(path, 'undefined is not JSON data');
    case 'object':
      break;
  }
  if (value === null) return null;
  const objectValue = value;
  if (seen.has(objectValue)) throw new MaterializeError(path, 'circular references are not JSON data');
  seen.add(objectValue);
  try {
    if (Array.isArray(objectValue)) return materializeArray(objectValue, path, seen);
    return materializeObject(objectValue, path, seen);
  } finally{
    seen.delete(objectValue);
  }
}
function materializeArray(value, path, seen) {
  const out = [];
  for(let index = 0; index < value.length; index++){
    if (!(index in value)) throw new MaterializeError(`${path}[${index}]`, 'sparse arrays are not JSON data');
    out.push(materialize(value[index], `${path}[${index}]`, seen));
  }
  for (const key of Object.keys(value)){
    const index = Number(key);
    if (!Number.isInteger(index) || index < 0 || index >= value.length) {
      throw new MaterializeError(`${path}.${key}`, 'arrays with non-index properties are not JSON data');
    }
  }
  if (Object.getOwnPropertySymbols(value).length > 0) {
    throw new MaterializeError(path, 'symbol-keyed properties are not plain JSON data');
  }
  return out;
}
function materializeObject(value, path, seen) {
  if (!hasPlainPrototype(value)) {
    throw new MaterializeError(path, 'only plain objects and arrays are JSON data (exotic prototype)');
  }
  if (Object.getOwnPropertySymbols(value).length > 0) {
    throw new MaterializeError(path, 'symbol-keyed properties are not plain JSON data');
  }
  const out = {};
  for (const key of Object.keys(value)){
    Object.defineProperty(out, key, {
      value: materialize(value[key], `${path}.${key}`, seen),
      enumerable: true,
      writable: true,
      configurable: true
    });
  }
  return out;
}
const SUPPORTED_AGENT_OPTIONS = new Set([
  'label',
  'phase',
  'schema',
  'provider',
  'model',
  'fork'
]);
const DEFERRED_AGENT_OPTIONS = new Set([
  'effort',
  'isolation',
  'agentType'
]);
class WorkflowExecution {
  started = 0;
  activeSlots = 0;
  slotWaiters = [];
  constructor(limits){
    this.limits = limits;
  }
  contain(promise) {
    promise.catch(()=>{});
    return promise;
  }
  materializeResult(raw) {
    try {
      return materializeFromRealm(raw, 'workflow result');
    } catch (error) {
      if (!(error instanceof MaterializeError)) throw error;
      throw new WorkflowError(`the workflow's return value is not plain JSON data — ${error.message}. Return only JSON-serializable objects/arrays/scalars.`, 'RESULT_UNSERIALIZABLE', {
        cause: error
      });
    }
  }
  acquireSlot() {
    if (this.activeSlots < this.limits.maxConcurrentAgents) {
      this.activeSlots += 1;
      return Promise.resolve();
    }
    return new Promise((resolve)=>{
      this.slotWaiters.push(()=>{
        this.activeSlots += 1;
        resolve();
      });
    });
  }
  releaseSlot() {
    this.activeSlots -= 1;
    const next = this.slotWaiters.shift();
    if (next) next();
  }
  async agent(rawPrompt, rawOpts) {
    if (typeof rawPrompt !== 'string' || rawPrompt.length === 0) {
      throw new WorkflowError('agent() requires a non-empty prompt string', 'INVALID_ARGUMENT');
    }
    const opts = this.readAgentOptions(rawOpts);
    return this.dispatch('agent', rawPrompt, opts);
  }
  // A completed read-only child whose history later agents can inherit. Returns an opaque handle or null.
  async discover(rawPrompt, rawOpts) {
    if (typeof rawPrompt !== 'string' || rawPrompt.length === 0) {
      throw new WorkflowError('discover() requires a non-empty prompt string', 'INVALID_ARGUMENT');
    }
    const opts = this.readAgentOptions(rawOpts, 'discover()');
    for (const key of Object.keys(opts)) {
      if (key !== 'label' && key !== 'phase') throw new WorkflowError(`discover() option "${key}" is not supported (supported: label, phase)`, 'UNSUPPORTED_OPTION');
    }
    return this.dispatch('discover', rawPrompt, opts);
  }
  async dispatch(type, rawPrompt, opts) {
    if (opts.fork !== undefined) {
      if (typeof opts.fork !== 'string' || opts.fork.length === 0) throw new WorkflowError('agent() option "fork" must be a handle returned by discover()', 'INVALID_ARGUMENT');
      if (opts.provider !== undefined || opts.model !== undefined) throw new WorkflowError('agent() option "fork" cannot change the model route', 'INVALID_ARGUMENT');
    }
    if (this.started >= this.limits.maxTotalAgents) {
      throw new WorkflowError(`this run reached its total agent cap (${this.limits.maxTotalAgents}) — a runaway-loop backstop; raise the applicable maxTotalAgents limit if the scale is intentional`, 'AGENT_CAP');
    }
    this.started += 1;
    const seq = this.started;
    const round = this.currentRound;
    const phase = opts.phase ?? this.currentPhase;
    await this.acquireSlot();
    try {
      const response = await request({
        type,
        prompt: rawPrompt,
        label: opts.label ?? '',
        round,
        phase,
        seq,
        provider: opts.provider,
        model: opts.model,
        schema: opts.schema,
        fork: opts.fork
      });
      if (response.error) throw new WorkflowError(response.error, response.code);
      return response.value;
    } finally{
      this.releaseSlot();
    }
  }
  readAgentOptions(rawOpts, fn = 'agent()') {
    if (rawOpts === undefined) return {};
    let opts;
    try {
      opts = materializeFromRealm(rawOpts, 'agent() options');
    } catch (error) {
      if (!(error instanceof MaterializeError)) throw error;
      throw new WorkflowError(`${fn} options must be plain JSON data — ${error.message}`, 'INVALID_ARGUMENT', {
        cause: error
      });
    }
    if (typeof opts !== 'object' || opts === null || Array.isArray(opts)) {
      throw new WorkflowError(`${fn} options must be an object`, 'INVALID_ARGUMENT');
    }
    const record = opts;
    for (const key of Object.keys(record)){
      if (SUPPORTED_AGENT_OPTIONS.has(key)) continue;
      if (DEFERRED_AGENT_OPTIONS.has(key)) {
        throw new WorkflowError(`${fn} option "${key}" is deferred and not supported by this engine (supported: label, phase, schema, provider, model, fork)`, 'UNSUPPORTED_OPTION');
      }
      throw new WorkflowError(`${fn} option "${key}" is not recognized (supported: label, phase, schema, provider, model, fork)`, 'UNSUPPORTED_OPTION');
    }
    for (const key of [
      'label',
      'phase',
      'provider',
      'model',
      'fork'
    ]){
      if (record[key] !== undefined && typeof record[key] !== 'string') {
        throw new WorkflowError(`${fn} option "${key}" must be a string`, 'INVALID_ARGUMENT');
      }
    }
    return record;
  }
  async parallel(rawThunks) {
    if (!Array.isArray(rawThunks)) {
      throw new WorkflowError('parallel() requires an array of zero-argument functions', 'INVALID_ARGUMENT');
    }
    this.assertItemCap(rawThunks.length, 'parallel()');
    const thunks = rawThunks.map((thunk, index)=>{
      if (typeof thunk !== 'function') {
        throw new WorkflowError(`parallel() item ${index} is not a function`, 'INVALID_ARGUMENT');
      }
      return thunk;
    });
    return Promise.all(thunks.map(async (thunk)=>{
      try {
        return await thunk();
      } catch (error) {
        if (error instanceof WorkflowError) throw error;
        return null;
      }
    }));
  }
  async pipeline(rawItems, rawStages) {
    if (!Array.isArray(rawItems)) {
      throw new WorkflowError('pipeline() requires an items array', 'INVALID_ARGUMENT');
    }
    this.assertItemCap(rawItems.length, 'pipeline()');
    if (rawStages.length === 0) {
      throw new WorkflowError('pipeline() requires at least one stage function', 'INVALID_ARGUMENT');
    }
    const stages = rawStages.map((stage, index)=>{
      if (typeof stage !== 'function') {
        throw new WorkflowError(`pipeline() stage ${index} is not a function`, 'INVALID_ARGUMENT');
      }
      return stage;
    });
    return Promise.all(rawItems.map(async (item, index)=>{
      let value = item;
      try {
        for (const stage of stages){
          value = await stage(value, item, index);
        }
        return value;
      } catch (error) {
        if (error instanceof WorkflowError) throw error;
        return null;
      }
    }));
  }
  assertItemCap(length, hook) {
    if (length > this.limits.maxItemsPerCall) {
      throw new WorkflowError(`${hook} received ${length} items — over the per-call cap (${this.limits.maxItemsPerCall}); split the work or raise maxItemsPerCall in the engine config`, 'ITEM_CAP');
    }
  }
  phase(title, round) {
    if (typeof title !== 'string' || title.length === 0) {
      throw new WorkflowError('phase() requires a non-empty title string', 'INVALID_ARGUMENT');
    }
    if (round !== undefined && (!Number.isSafeInteger(round) || round < 1)) {
      throw new WorkflowError('round must be a positive safe integer', 'INVALID_ARGUMENT');
    }
    this.currentRound = round;
    this.currentPhase = title;
    emit({
      type: 'phase',
      title, round
    });
  }
  log(message) {
    if (typeof message !== 'string') {
      throw new WorkflowError('log() requires a message string', 'INVALID_ARGUMENT');
    }
    emit({
      type: 'log',
      message
    });
  }
}

const execution = new WorkflowExecution(input.limits)
const pending = new Map()
const stringify = JSON.stringify
const parse = JSON.parse
const emit = message => send(stringify(message))
function request(message) {
  return new Promise(resolve => {
    pending.set(message.seq, resolve)
    emit(message)
  })
}
Object.assign(globalThis, {
  args: input.args,
  agent: (prompt, opts) => execution.contain(execution.agent(prompt, opts)),
  // Present only when the host can fork a finished child; scripts feature-test it.
  ...(input.limits.discover ? { discover: (prompt, opts) => execution.contain(execution.discover(prompt, opts)) } : {}),
  parallel: thunks => execution.contain(execution.parallel(thunks)),
  pipeline: (items, ...stages) => execution.contain(execution.pipeline(items, stages)),
  phase: (title, round) => execution.phase(title, round),
  log: message => execution.log(message),
})
return {
  reply(line) {
    const response = parse(line)
    const resolve = pending.get(response.seq)
    pending.delete(response.seq)
    resolve(response)
  },
  async finish(script) {
    try {
      const raw = await script
      emit({ type: 'result', value: raw === undefined ? null : execution.materializeResult(raw) })
    } catch (error) {
      emit({ type: 'error', error: renderThrown(error).slice(0, 4096), code: error instanceof WorkflowError ? error.code : 'RUN_FAILED' })
    }
  },
}
})
