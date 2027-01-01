import { dispatch, resolveWorkflow, roots } from './index.mjs'

export function installCatalog(ctx, config) {
  ctx.inject(['connection'], scope => {
    scope.effect(() => scope.connection.fetch.register({
      path: '/dsh-workflows', methods: ['POST'], requestBody: 'buffered',
      async fetch(request) {
        try {
          if (request.headers.get('content-type')?.split(';')[0] !== 'application/json') throw new Error('expected JSON')
          const { action, sessionId, name, scope, meta, script, overwrite, args } = await request.json()
          const agent = typeof sessionId === 'string' && ctx.agents.get(sessionId)
          if (!agent?.session || agent.session.header.origin === 'subagent') throw new Error('open a live parent session first')
          const call = (tool, input) => dispatch(ctx, agent, request.signal, tool, input)
          switch (action) {
            case 'list': return Response.json(await call('list_workflows', {}))
            case 'read': {
              const { workflows } = await call('list_workflows', {})
              const entry = workflows.find(w => w.name === name && (!scope || scope === w.scope))
              if (!entry) throw new Error('workflow unavailable; refresh the catalog')
              const dirs = roots(ctx.workingDirectory.get(agent.session), config.globalDir)
              const wf = resolveWorkflow(dirs, name)
              if (wf.path !== entry.path) throw new Error('workspace changed; refresh the catalog')
              return Response.json({ name, ...wf })
            }
            case 'save': return Response.json(await call('save_workflow', { name, scope, meta, script, overwrite }))
            case 'run': return Response.json(await call('run_workflow', { name, scope, args, run_in_background: true }))
            default: throw new Error('unknown workflow action')
          }
        } catch (error) {
          return Response.json({ error: error.message }, { status: 400 })
        }
      },
    }), 'workflows: catalog')
  })
}
