// Run separately with a pinned host source tree and test-only React, esbuild and Playwright.
import { strict as assert } from 'node:assert'
import { execFileSync } from 'node:child_process'
import { cpSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { buildSync, transformSync } from 'esbuild'
import { chromium } from 'playwright-core'

const source = process.argv[2]
const scratch = mkdtempSync(join(realpathSync('.'), 'hierarchy-test-'))
const read = file => readFileSync(file, 'utf8')
let browser
try {
  for (const pkg of ['ui-session-panel','ui-subagent']) {
    const dir = `client/${pkg}`
    assert.equal(JSON.parse(read(join(source,dir,'package.json'))).version,'0.4.0-rc.2')
    cpSync(join(source,dir,'src'),join(scratch,dir,'src'),{recursive:true})
  }
  execFileSync('git',['apply','--no-index','--include=client/*/src/**'],{
    cwd:scratch,env:{...process.env,GIT_CEILING_DIRECTORIES:realpathSync('.')},
    input:read(new URL('../subagents-0.4.0-rc.2.patch',import.meta.url))})
  const modules = {}
  for (const [name,file] of Object.entries({panel:'ui-session-panel/src/client/ActivitySection.tsx',
    catalog:'ui-subagent/src/client/SubagentCatalog.tsx', actions:'ui-subagent/src/client/SubagentRowActions.tsx',
    native:'ui-subagent/src/client/index.ts'})) {
    modules[name]=transformSync(read(join(scratch,'client',file)),{loader:'tsx',jsx:'automatic',format:'cjs'}).code
  }
  const react=buildSync({stdin:{contents:`window.React=require('react'); window.jsx=require('react/jsx-runtime'); window.dom=require('react-dom'); window.client=require('react-dom/client')`,resolveDir:process.cwd()},bundle:true,write:false}).outputFiles[0].text
  browser=await chromium.launchPersistentContext(join(scratch,'profile'),{executablePath:process.env.CHROMIUM,headless:true})
  const page=await browser.newPage()
  page.on('pageerror',e=>{throw e})
  await page.addScriptTag({content:react})
  await page.evaluate(({modules,plugin})=>{
    const h=React.createElement, slots={}, opened=[], mock=()=>null
    const primitives=new Proxy({HoverCardGroup:({children})=>children,HoverCard:({anchor,content})=>h('div',null,anchor,content),Tooltip:({children})=>children,relativeTime:()=>({unit:'now'})},{get:(o,k)=>o[k]??mock})
    const loaded={'react':React,'react/jsx-runtime':jsx,'@deepseek-ai/dsh-client-ui-primitives/client':primitives,
      './PanelDetails.tsx':{PanelDetails:({title,lines})=>h('span',{className:'hover'},title,lines)},
      './ActivityStatusIcon.tsx':{ActivityStatusIcon:mock},'./sidebar-chat/index.tsx':{registerSidebarChat:mock,subagentChatAddress:a=>a}}
    function load(key) {
      const module={exports:{}}
      new Function('module','exports','require',modules[key])(module,module.exports,k=>loaded[k]??{})
      return module.exports
    }
    loaded['./SubagentCatalog.tsx']=load('catalog'); loaded['./SubagentRowActions.tsx']=load('actions')
    const {ActivitySection,selectAutoCollapsedSections}=load('panel')
    const list={projectionsBySession:{},byId:{}}, t=(key,p)=>p?.path??p?.label??key
    let allowed=true, definition, source
    const ctx={effect:fn=>fn(),inject:(_,fn)=>fn(ctx),locale:{register:mock,bind:()=>t,getSnapshot:()=>({revision:0})},
      slots:{inject:(_,fn)=>fn(),register:(opts,component)=>{slots[opts.name]={...opts,component}}},
      sessionPanelActivities:{register:value=>{source=value}},uiSession:{sessionStatus:{getSnapshot:()=>new Map()}},
      uiConversation:{events:{register:d=>{definition=d}},binding:()=>({target:()=>({})})},
      sessions:{list:{getSnapshot:()=>list},binding:()=>({eventSource:{}}),subagentAddress:id=>{
        for(const [parentSessionId,p] of Object.entries(list.projectionsBySession)) {
          const e=p.values.subagentCatalog.find(e=>e.id===id)
          if(e)return {parentSessionId,childSessionId:id,mode:e.mode}
        }
      }},get:()=>({source:()=>({getSnapshot:()=>allowed})}),uiWorkspace:{openSession:a=>opened.push(a)},
      sidebarRightTabs:{register:mock},sidebarRight:{openResource:a=>opened.push(a)}}
    load('native').apply(ctx)
    window.__ModuleLoader__={load:({factory})=>factory(()=>React).apply(ctx)}
    new Function(plugin)()
    const root=client.createRoot(document.body.appendChild(document.createElement('main')))
    window.opened=opened; window.deny=()=>{allowed=false}
    window.draw=({parent='P',count=1,grouped=1,round=1,nested=false,finish=false,live=false,legacy=false})=>{
      allowed=true
      const ids=Array.from({length:count},(_,i)=>i?'B'+i:'A')
      const catalog=ids=>({state:'ready',values:{subagentCatalog:ids.map(id=>({id,label:id==='A'?(legacy?'PRIVATE':'demo child 1'):id,mode:'continuable',createdAt:1}))}})
      list.projectionsBySession={P:catalog(ids),A:catalog(nested?['B']:[])}
      for(const id of [...ids,'B'])list.byId[id]={updatedAt:2,running:live&&id==='A',projectionValues:{subagentTiming:{settledMs:1,lastTurnCompleted:true}}}
      const items=source.observe(parent).getSnapshot()
      const matches=[]
      function add(type,data){matches.push({event:{type:'tool-workflow/'+type,seq:matches.length,data:{...data,runId:'r'}},location:{kind:'session'}})}
      add('run-start',{name:'demo'});add('phase',{title:'verify',round:1})
      for(const [i,childId] of (parent==='A'?['B']:ids.slice(0,grouped)).entries()) {
        const info={seq:i+1,phase:'verify',round:1,childId,label:'PRIVATE'}
        add('agent-start',info);add('agent-end',{...info,outcome:i?'completed':'failed'})
      }
      if(round!==1)add('phase',{title:'verify',round})
      if(finish)add('run-end',{stopReason:'completed'})
      const node=definition.buildViewNode({start:matches[0],matches,key:'r',id:'r'})
      const props={sessionId:parent,useSessions:f=>f(list),useWorkflowEvents:f=>f({entries:matches}),useWorkflowChat:f=>f({nodes:{values:()=>[node]}})}
      function renderSlot(name,owner,{entryKey,fallback}) {
        const slot=slots[name]
        if(!slot || slot.key!==entryKey)return fallback
        return h(slot.component,{...props,...slot.inject(parent),...owner,t})
      }
      dom.flushSync(()=>root.render(h('div',{key:parent},h('article',null,renderSlot('conversation.chat.node',{node},{entryKey:'workflow-run'})),
        h(ActivitySection,{activityId:'subagents',items,fold:selectAutoCollapsedSections([{id:'subagents',items}]).has('subagents'),sectionTitle:'Subagents',dismissOverlay:mock,renderSlot,useContextMenu:()=>({getTriggerProps:()=>({})}),t}))))
    }
  },{modules,plugin:read(new URL('../lib/client.js',import.meta.url))})
  const draw=opts=>page.evaluate(opts=>window.draw(opts),opts)
  const panel=page.locator('[data-session-panel-activities]')
  await draw({})
  for(const scope of [page.locator('article'),panel]) await scope.locator('summary').nth(1).click()
  await draw({live:true})
  for(const scope of [page.locator('article'),panel]) assert.equal(await scope.locator('details').nth(1).evaluate(e=>e.open),false)
  await draw({round:2}); await draw({})
  for(const scope of [page.locator('article'),panel]) assert.equal(await scope.locator('details').nth(1).evaluate(e=>e.open),true)
  async function actions(id) {
    const row=panel.locator(`[data-activity-row="${id}"]`)
    assert.equal(await row.count(),1)
    await row.locator('button').first().click()
    await row.locator('[data-subagent-open-aside]').click()
  }
  await draw({grouped:0,nested:true})
  assert.equal(await panel.locator('summary').count(),0)
  assert.match(await panel.innerText(),/demo child 1/)
  await actions('A')
  await draw({nested:true,legacy:true})
  assert.doesNotMatch(await panel.innerHTML(),/PRIVATE/)
  assert.match(await panel.locator('[data-activity-item="B"] .hover').innerText(),/demo child 1/)
  await actions('A');await actions('B')
  await page.evaluate(()=>window.deny());await actions('A')
  await draw({parent:'A',nested:true})
  await actions('B')
  const a={parentSessionId:'P',childSessionId:'A',mode:'continuable'}
  const b={parentSessionId:'A',childSessionId:'B',mode:'continuable'}
  assert.deepEqual(await page.evaluate(()=>window.opened),[a,a,a,a,b,b,b,b])
  await draw({finish:true,live:true})
  assert.match(await panel.innerText(),/native running/)
  assert.equal(await panel.locator('details[open]').count(),0)
  await draw({finish:true});assert.doesNotMatch(await panel.innerText(),/native running/)
  for (const grouped of [11,1]) {
    await draw({count:11,grouped})
    assert.match(await panel.innerText(),/Round 1 · running/)
    assert.match(await panel.innerText(),/verify · running/)
    assert.match(await panel.innerText(),/1 failed/)
    const rows=panel.locator('[data-activity-row]'), fold=panel.locator('[data-activity-fold]')
    assert.equal(await rows.count(),0)
    await fold.click()
    assert.equal(await rows.count(),11)
    assert.equal(await panel.locator('[data-activity-status="done"]').count(),11)
    assert.equal(await panel.locator('section [data-activity-row]').count(),grouped)
    if(grouped===1)await actions('B1')
    await fold.click()
    assert.equal(await rows.count(),0)
    assert.match(await panel.innerText(),/verify · running/)
    await panel.locator('summary').nth(1).click()
    await draw({count:11,grouped})
    assert.match(await panel.innerText(),/1 failed/)
    assert.doesNotMatch(await panel.innerText(),/verify/)
    await fold.click()
    assert.doesNotMatch(await panel.innerText(),/verify/)
    await fold.click()
    await panel.locator('summary').nth(1).click()
  }
  console.log('Native hierarchy browser checks passed')
} finally {
  await browser?.close()
  if (scratch.startsWith(join(realpathSync('.'),'hierarchy-test-'))) rmSync(scratch,{recursive:true,force:true})
}
