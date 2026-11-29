'use strict';
const crypto=require('node:crypto');
const fs=require('node:fs');
const EXT='io.modelcontextprotocol/skills';
const MIME='text/markdown';
const PREFIX='@hotplug/skills/';
const LIST=PREFIX+'list',GET=PREFIX+'get',READ=PREFIX+'read';
const MAX_BYTES=2*1024*1024;
const MAX_FILES=128,MAX_SKILLS=32,PAGE=20;
const isObject=v=>v!==null&&typeof v==='object'&&!Array.isArray(v);
const own=(v,k)=>Object.prototype.hasOwnProperty.call(v,k);
const error=(message,code=-32602)=>Object.assign(new Error(message),{code});
const hints={ttlMs:300000,cacheScope:'private'};
const BUILTIN=[
  {name:'hotplug-discovery',description:'Find and invoke MCP tools using the cached catalog, without loading every schema.',
    body:'# Hotplug discovery\n\nCall all_tools with no arguments. Full schemas are returned for enabled executable tools. Fully disabled categories appear by name only; disabled leaves in mixed categories appear by name. Use Hotplug Control list_tools for an exact category inventory when necessary and manage_tools only with permission. For nested tools use their native inspector and dispatcher. Never repeat an uncertain mutation.\n',
    files:{'references/navigation.md':'# Navigation\n\nInspect the compact catalog first. If a disabled category must be investigated, explicitly request its inventory with Hotplug Control list_tools. Use the exact returned names. Do not call disabled capabilities directly.\n'}},
  {name:'hotplug-batch-tasks',description:'Execute independent or ordered MCP calls and track explicitly deferred batches.',
    body:'# Batch calls\n\nPrefer call_tools when two or more calls are needed. Sequential is the default; only independent operations may run in parallel. For a long-running batch, execution=async starts a task if deferred results are appropriate. Poll the returned task identifier; do not repeat the original operation. Cancellation does not undo already dispatched work. Check per-item results. Unreal build jobs and other upstream job APIs remain separate from Hotplug batch tasks.\n'}
];
function safeName(s){return typeof s==='string'&&s.length<=64&&/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(s);}
function safePath(s){return typeof s==='string'&&s.length<=240&&s.split('/').every(p=>p!=='.'&&p!=='..'&&/^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/.test(p));}
function digest(text){return 'sha256:'+crypto.createHash('sha256').update(text,'utf8').digest('hex');}
function mime(file){return /\.md$/i.test(file)?MIME:/\.json$/i.test(file)?'application/json':'text/plain';}
function paginate(rows,cursor){
  let start=0;
  if(cursor!==undefined&&cursor!==null){
    if(typeof cursor!=='string'||!/^(?:0|[1-9][0-9]{0,5})$/.test(cursor))throw error('Invalid cursor.');
    start=Number(cursor);if(start>rows.length)throw error('Invalid cursor.');
  }
  return {rows:rows.slice(start,start+PAGE),...(start+PAGE<rows.length?{nextCursor:String(start+PAGE)}:{})};
}
function createRegistry(bundles=BUILTIN){
  if(!Array.isArray(bundles)||bundles.length>MAX_SKILLS)throw error('Invalid skill registry.');
  const entries=new Map(),resources=new Map(),directories=new Map();
  let bytes=0,files=0;
  function addChild(dir,child){if(!directories.has(dir))directories.set(dir,new Map());directories.get(dir).set(child.uri,child);}
  for(const b of bundles){
    if(!isObject(b)||!safeName(b.name)||typeof b.description!=='string'||!b.description.trim()||b.description.length>1024||typeof b.body!=='string')throw error('Invalid skill metadata.');
    if(b.files!==undefined&&!isObject(b.files))throw error('Invalid skill files.');
    const root='skill://hotplug/'+b.name,uri=root+'/SKILL.md';
    if(entries.has(uri))throw error('Duplicate skill name.');
    const frontmatter={name:b.name,description:b.description};
    const main='---\nname: '+b.name+'\ndescription: '+JSON.stringify(b.description)+'\n---\n\n'+b.body;
    const raw=[['SKILL.md',main],...Object.entries(b.files||{})];
    const paths=new Set(),pathKinds=new Map(),manifest=[];
    for(const [file,text] of raw){
      if(!safePath(file)||typeof text!=='string'||paths.has(file.toLowerCase())||
        (file!=='SKILL.md'&&file.toLowerCase().endsWith('/skill.md')))throw error('Invalid or duplicate skill file path.');
      paths.add(file.toLowerCase());
      const parts=file.split('/');
      for(let i=1;i<parts.length;i++){
        const k=parts.slice(0,i).join('/').toLowerCase();
        if(pathKinds.get(k)==='file')throw error('File/directory conflict.');
        pathKinds.set(k,'directory');
      }
      if(pathKinds.get(file.toLowerCase())==='directory')throw error('File/directory conflict.');
      pathKinds.set(file.toLowerCase(),'file');
      const size=Buffer.byteLength(text,'utf8');
      bytes+=size;files++;
      if(bytes>MAX_BYTES||files>MAX_FILES)throw error('Skill registry size limit exceeded.');
      const resourceUri=root+'/'+file;
      const resource={uri:resourceUri,name:parts[parts.length-1],mimeType:mime(file)};
      resources.set(resourceUri,{resource,text,digest:digest(text),size});
      manifest.push({uri:resourceUri,digest:digest(text),size});
      for(let i=0;i<parts.length-1;i++){
        const parent=i===0?root:root+'/'+parts.slice(0,i).join('/');
        const dir=root+'/'+parts.slice(0,i+1).join('/');
        addChild(parent,{uri:dir,name:parts[i],mimeType:'inode/directory'});
      }
      addChild(parts.length===1?root:root+'/'+parts.slice(0,-1).join('/'),resource);
    }
    entries.set(uri,{uri,frontmatter,resources:manifest.sort((a,b)=>a.uri.localeCompare(b.uri))});
  }
  const sorted=rows=>rows.sort((a,b)=>a.uri.localeCompare(b.uri));
  function list(key,rows,cursor){const p=paginate(rows,cursor);return {[key]:p.rows,...(p.nextCursor?{nextCursor:p.nextCursor}:{}),...hints};}
  function handle(method,params={}){
    if(!isObject(params))throw error('Invalid params.');
    switch(method){
      case 'skills/list':return list('skills',sorted([...entries.values()]),params.cursor);
      case 'skills/get':{const e=entries.get(params.uri);if(!e)throw error('Unknown skill URI.');return {skill:e,...hints};}
      case 'resources/list':return list('resources',sorted([...resources.values()].map(r=>r.resource)),params.cursor);
      case 'resources/templates/list':return {resourceTemplates:[],...hints};
      case 'resources/directory/read':{const d=directories.get(params.uri);if(!d)throw error('Unknown skill directory URI.');return list('resources',sorted([...d.values()]),params.cursor);}
      case 'resources/read':{const r=resources.get(params.uri);if(!r)throw error('Unknown skill resource URI.');return {contents:[{uri:r.resource.uri,mimeType:r.resource.mimeType,text:r.text}],...hints};}
      default:throw error('Method not found: '+method,-32601);
    }
  }
  return {handle,capabilities:{resources:{},extensions:{[EXT]:{directoryRead:true}}}};
}
function createDefaultRegistry({file=process.env.MCPHOTPLUG_SKILLS_FILE,readFile=fs.readFileSync,stat=fs.statSync,onWarning=()=>{}}={}){
  if(!file)return createRegistry();
  try{
    // An operator must explicitly configure this one JSON bundle file.
    // Never resolve client-provided paths or scan allow folders.
    if(stat(file).size>MAX_BYTES)throw error('Skill registry file too large.');
    const parsed=JSON.parse(readFile(file,'utf8'));
    if(!Array.isArray(parsed))throw error('Expected an array of bundles.');
    return createRegistry([...BUILTIN,...parsed]);
  }catch(_){onWarning('Custom skill registry rejected; serving only built-in skills.');return createRegistry();}
}
function capabilities(base,registry){return {...base,...registry.capabilities,extensions:{...(base.extensions||{}),...registry.capabilities.extensions}};}
function fallback(registry,toolId,args){
  const method=toolId===LIST?'skills/list':toolId===GET?'skills/get':toolId===READ?'resources/read':null;
  if(!method)return null;
  try{
    if(!isObject(args)||Object.keys(args).some(k=>!(method==='skills/list'?['cursor']:['uri']).includes(k)))throw error('Invalid skill arguments.');
    const value=registry.handle(method,args);
    return {content:[{type:'text',text:JSON.stringify(value)}],structuredContent:value};
  }catch(e){return {isError:true,content:[{type:'text',text:e.message}],structuredContent:{code:'SKILL_ERROR',message:e.message}};}
}
module.exports={EXT,BUILTIN,createRegistry,createDefaultRegistry,capabilities,fallback,LIST,GET,READ};
