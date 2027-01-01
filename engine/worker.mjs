// Executed with --eval inside a disposable bwrap namespace, never in the plugin.
import { createContext, Script } from 'node:vm'
import { createInterface } from 'node:readline'

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity })
const send = line => {
  if (typeof line !== 'string' || Buffer.byteLength(line) > 4_194_304) {
    process.stderr.write('workflow worker message too large')
    process.exit(1)
  }
  process.stdout.write(line + '\n')
}
lines.once('line', line => {
  const { guest, script, args, limits } = JSON.parse(line)
  const realm = createContext(Object.create(null), { codeGeneration: { strings: false, wasm: false } })
  const setup = new Script(guest).runInContext(realm)
  const input = new Script(`JSON.parse(${JSON.stringify(JSON.stringify({ args, limits }))})`).runInContext(realm)
  const bridge = setup(send, input)
  lines.on('line', reply => bridge.reply(reply))
  try {
    const body = new Script(`(async () => {\n${script}\n})()`, { filename: 'workflow', lineOffset: -1 })
    void bridge.finish(body.runInContext(realm, { timeout: limits.syncTimeoutMs }))
  } catch (error) {
    send(JSON.stringify({ type: 'error', error: String(error).slice(0, 4096) }))
  }
})
