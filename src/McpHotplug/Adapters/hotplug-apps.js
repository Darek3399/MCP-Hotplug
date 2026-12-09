'use strict';
// Explicit opt-in; this UI is a read-only projection of the tool result already
// returned to the host. It has no independent data or tool execution channel.
const EXT='io.modelcontextprotocol/ui';
const URI='ui://hotplug/catalog.html';
const MIME='text/html;profile=mcp-app';
const APP_VERSION='2026-01-26';
const JS=String.raw`
(function(){
'use strict';
const parent=window.parent;
if(parent===window)return;
const status=document.getElementById('status'), rows=document.getElementById('rows'), search=document.getElementById('filter');
let ready=false, closed=false, data=[];
function scalar(v){return typeof v==='string'?v.slice(0,512):typeof v==='number'||typeof v==='boolean'?String(v):'';}
function send(method,params,id){if(closed)return;parent.postMessage({jsonrpc:'2.0',method,params,...(id===undefined?{}:{id})},'*');}
function render(){
  rows.replaceChildren();
  const q=search.value.toLowerCase().trim();
  let count=0;
  for(const item of data){
    const label=[item.name,item.server_name,item.server_id,item.tool_id,item.category_id,item.id].map(scalar).filter(Boolean).join(' · ');
    const state=scalar(item.status||item.state||(typeof item.enabled==='boolean'?(item.enabled?'enabled':'disabled'):''));
    if(q&&!(label+' '+state).toLowerCase().includes(q))continue;
    if(count>=200)break;
    const tr=document.createElement('tr');
    for(const v of [label||'(unnamed)',state||'—']){const td=document.createElement('td');td.textContent=v;tr.appendChild(td);}
    rows.appendChild(tr);count++;
  }
  status.textContent=count+' displayed / '+data.length+' rows in this result. Filter locally to narrow the displayed rows.';
}
function accept(result){
  if(!result||typeof result!=='object')return;
  if(result.isError===true){data=[];rows.replaceChildren();status.textContent='The tool returned an error. See the text result.';return;}
  let v=result.structuredContent;
  if(!v&&Array.isArray(result.content)){
    for(const block of result.content){if(block&&block.type==='text'&&typeof block.text==='string'&&block.text.length<=4000000){try{v=JSON.parse(block.text);break;}catch{}}}
  }
  if(!v||typeof v!=='object'){data=[];rows.replaceChildren();status.textContent='No catalog rows in this result.';return;}
  const list=[];
  const add=item=>{if(list.length<2000&&item&&typeof item==='object')list.push(item);};
  function disabledNames(items,server,prefix='',depth=0){
    if(!Array.isArray(items)||depth>16)return;
    for(const item of items){
      if(list.length>=2000)break;
      if(typeof item==='string')add({name:prefix+item,server_id:server,status:'disabled tool'});
      else if(item&&typeof item==='object'&&!Array.isArray(item)){
        for(const [name,children] of Object.entries(item))disabledNames(children,server,prefix+name+' / ',depth+1);
      }
    }
  }
  function categories(tree,server,prefix='',depth=0){
    if(depth>16||!tree||typeof tree!=='object')return;
    for(const [name,node] of Object.entries(tree)){
      if(list.length>=2000)break;
      const path=prefix+name;
      if(typeof node==='string')add({name:path,server_id:server,status:node});
      else if(node&&typeof node==='object'){
        add({name:path,server_id:server,status:'category'});
        categories(node,server,path+' / ',depth+1);
      }
    }
  }
  function inventory(branch,server,prefix='',depth=0){
    if(depth>16||!branch||typeof branch!=='object')return;
    for(const name of Array.isArray(branch.tools)?branch.tools:[]){
      if(list.length>=2000)break;
      if(typeof name==='string')add({name:prefix+name,server_id:server,status:'enabled tool'});
    }
    for(const [name,child] of Object.entries(branch.categories||{})){
      if(list.length>=2000)break;
      const path=prefix+name;
      add({name:path,server_id:server,status:'category'});
      inventory(child,server,path+' / ',depth+1);
    }
  }
  for(const [server,branch] of Object.entries(v.inventory||{}))inventory(branch,server);
  for(const [server,tree] of Object.entries(v.hierarchy||{}))categories(tree,server);
  for(const path of Array.isArray(v.disabled_tools)?v.disabled_tools:[])
    if(typeof path==='string')add({name:path,status:'disabled tool'});
  for(const tool of Array.isArray(v.nested_tools)?v.nested_tools:[])
    if(tool&&typeof tool.name==='string')add({name:tool.name,category_id:tool.category,status:'nested tool'});
  if(Array.isArray(v.servers)){
    for(const server of v.servers){
      if(!server||typeof server!=='object')continue;
      add(server);
      if(server.enabled===false)continue;
      const id=server.id||server.server_id||'';
      for(const name of Array.isArray(server.enabled_categories)?server.enabled_categories:[])
        if(typeof name==='string')add({name,server_id:id,status:'enabled/mixed category'});
      for(const name of Array.isArray(server.disabled_categories)?server.disabled_categories:[])
        if(typeof name==='string')add({name,server_id:id,status:'disabled category'});
      disabledNames(server.disabled_tools,id);
    }
  }
  if(typeof v.tool_id==='string')add(v);
  for(const branch of Array.isArray(v.branches)?v.branches:[]){
    add({name:branch.path,status:branch.status});
    categories(branch.categories,'',branch.path+' / ');
  }
  for(const item of Array.isArray(v.tools)?v.tools:Array.isArray(v.results)?v.results:[])add(item);
  data=list;render();
}
window.addEventListener('message',function(event){
  if(event.source!==parent||closed)return;
  const m=event.data;if(!m||m.jsonrpc!=='2.0')return;
  if(m.id===1&&!m.method&&!ready){if(m.error||!m.result||m.result.protocolVersion!=='2026-01-26'){status.textContent='MCP App initialization was not accepted.';return;}ready=true;send('ui/notifications/initialized',{});return;}
  if(!ready)return;
  if(m.method==='ui/notifications/tool-result')accept(m.params);
  if(m.method==='ui/notifications/tool-cancelled'){data=[];rows.replaceChildren();status.textContent='Tool execution was cancelled.';}
  if(m.method==='ui/resource-teardown'&&m.id!==undefined){parent.postMessage({jsonrpc:'2.0',id:m.id,result:{}},'*');closed=true;data=[];rows.replaceChildren();}
});
search.addEventListener('input',render);
send('ui/initialize',{appInfo:{name:'Hotplug Catalog',version:'1.0.0'},appCapabilities:{},protocolVersion:'2026-01-26'},1);
})();
`;
const HTML='<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Hotplug Catalog</title><style>:root{color-scheme:light dark;font:14px system-ui,sans-serif}body{margin:12px}h1{font-size:17px;margin:0 0 10px}input{box-sizing:border-box;width:100%;padding:8px;border:1px solid #888;border-radius:6px;background:transparent;color:inherit}p{opacity:.8}table{width:100%;border-collapse:collapse;text-align:left;overflow-wrap:anywhere}td,th{padding:7px;border-bottom:1px solid #8884}th:last-child{width:25%}</style></head><body><h1>Hotplug catalog</h1><input id="filter" type="search" placeholder="Filter this result" aria-label="Filter catalog rows"><p id="status" role="status">Waiting for tool result…</p><table><thead><tr><th>Name / ID</th><th>Status</th></tr></thead><tbody id="rows"></tbody></table><script>'+JS+'</script></body></html>';
function createRegistry(enabled=false){return {enabled:enabled===true};}
function createDefaultRegistry(){return createRegistry(process.env.MCPHOTPLUG_ENABLE_APPS==='1');}
function capabilities(base,registry){
  if(!registry.enabled)return base;
  return {...base,resources:{...(base.resources||{})},extensions:{...(base.extensions||{}),[EXT]:{}}};
}
function decorateTools(tools,registry){
  if(!registry.enabled)return tools;
  return tools.map(t=>t.name==='all_tools'?{...t,_meta:{...(t._meta||{}),ui:{...((t._meta||{}).ui||{}),resourceUri:URI,visibility:['model']}}}:t);
}
function handle(registry,skillRegistry,method,params={}){
  if(!registry.enabled)return skillRegistry.handle(method,params);
  if(method==='resources/read'&&params&&params.uri===URI){
    return {contents:[{uri:URI,mimeType:MIME,text:HTML,_meta:{ui:{csp:{connectDomains:[],resourceDomains:[],frameDomains:[],baseUriDomains:[]}}}}],ttlMs:300000,cacheScope:'private'};
  }
  const value=skillRegistry.handle(method,params);
  if(method==='resources/list'&&(params.cursor===undefined||params.cursor===null||params.cursor==='0'))
    return {...value,resources:[{uri:URI,name:'Hotplug catalog',mimeType:MIME},...value.resources]};
  return value;
}
module.exports={EXT,URI,MIME,APP_VERSION,JS,HTML,createRegistry,createDefaultRegistry,capabilities,decorateTools,handle};
