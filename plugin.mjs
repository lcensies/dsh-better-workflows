import { apply as installSaved, inject as savedServices } from './index.mjs'
import { installRuntime } from './runtime.mjs'
import { installRalph } from './ralph.mjs'
import { installCatalog } from './catalog.mjs'
import { installDurable } from './engine/integration.mjs'
export { trustedWorkflows } from './engine/integration.mjs'

export { name, Config } from './index.mjs'
export const inject = [...savedServices, 'agents', 'subagents', 'jobs']

export function apply(ctx, config) {
  let quick
  installRuntime(ctx, (input, exec) => {
    if (!quick) throw new Error('durable workflow denied')
    return quick.launch(input, exec)
  })
  installSaved(ctx, { ...config, forwardQuick: (args, exec) => quick?.forward(args, exec) })
  installRalph(ctx)
  installCatalog(ctx, config)
  ctx.inject(['workflowAuthority'], scope => { quick = installDurable(scope, scope.workflowAuthority) })
}
