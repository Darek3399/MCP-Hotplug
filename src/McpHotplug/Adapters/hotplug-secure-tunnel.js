'use strict';
// Explicit operator launcher for the official OpenAI tunnel-client. Never runs
// as part of gateway startup, discovery, polling, or a remotely callable tool.
const fs=require('node:fs');
const path=require('node:path');
const os=require('node:os');
const http=require('node:http');
const cp=require('node:child_process');
const systemEnv=['SystemRoot','SystemDrive','WINDIR','PATH','PATHEXT','TEMP','TMP','USERPROFILE','HOME','LOCALAPPDATA','APPDATA','PROGRAMDATA','COMSPEC','LANG','LC_ALL'];
function parseArgs(argv){
  const mode=argv[0];
  if(!['doctor','run','plan'].includes(mode))throw Error('Use plan, doctor or run.');
  const opts={mode,port:8004,confirm:false};
  const seen=new Set();
  for(let i=1;i<argv.length;i++){
    const k=argv[i];
    if(seen.has(k))throw Error('Duplicate option: '+k);seen.add(k);
    if(k==='--confirm'){opts.confirm=true;continue;}
    if(!['--client','--tunnel-id','--port'].includes(k)||i+1>=argv.length)throw Error('Invalid option.');
    const value=argv[++i];
    if(k==='--client')opts.client=value;
    if(k==='--tunnel-id')opts.tunnelId=value;
    if(k==='--port')opts.port=Number(value);
  }
  return opts;
}
function createPlan(opts,env={},deps={isAbsolute:path.isAbsolute,exists:fs.existsSync}){
  if(!opts||!['doctor','run','plan'].includes(opts.mode))throw Error('Invalid mode.');
  const id=opts.tunnelId||env.CONTROL_PLANE_TUNNEL_ID;
  if(typeof id!=='string'||!/^tunnel_[a-zA-Z0-9]{8,128}$/.test(id))throw Error('Provide a valid Platform tunnel ID.');
  if(!Number.isInteger(opts.port)||opts.port<1024||opts.port>65535||[8000,8001,8003,8005,8006].includes(opts.port))throw Error('Use the public Hotplug gateway port (normally 8004), not an internal server port.');
  const client=opts.client;
  if(typeof client!=='string'||!deps.isAbsolute(client)||!/^tunnel-client(?:\.exe)?$/i.test(client.split(/[\\/]/).pop())||!deps.exists(client))throw Error('Provide the absolute path to an installed official tunnel-client binary.');
  if(opts.mode==='run'&&!opts.confirm)throw Error('Running a tunnel requires --confirm. This exposes the selected MCP gateway to the associated authorized OpenAI workspace.');
  const endpoint='http://127.0.0.1:'+opts.port+'/mcp';
  const config=[
    'config_version: 1',
    'control_plane:',
    '  base_url: https://api.openai.com',
    '  tunnel_id: '+id,
    '  api_key: env:CONTROL_PLANE_API_KEY',
    'mcp:',
    '  server_urls:',
    '    - channel: main',
    '      url: '+endpoint,
    '  oauth_discovery: disabled',
    'health:',
    '  listen_addr: 127.0.0.1:0',
    'admin_ui:',
    '  open_browser: false',
    'cloudflared:',
    '  managed: false',
    ''
  ].join('\n');
  // Do not inherit arbitrary profile/config, proxy, admin credentials, extra
  // channels, Harpoon targets, or MCP manager keys from the desktop process.
  const childEnv={};
  for(const key of systemEnv){
    const actual=Object.keys(env).find(k=>k.toLowerCase()===key.toLowerCase());
    if(actual&&typeof env[actual]==='string')childEnv[key]=env[actual];
  }
  if(opts.mode!=='plan'){
    const secret=env.CONTROL_PLANE_API_KEY;
    if(typeof secret!=='string'||!secret.trim()||/[\r\n\0]/.test(secret))throw Error('Set a restricted CONTROL_PLANE_API_KEY in the local process environment.');
    childEnv.CONTROL_PLANE_API_KEY=secret;
  }
  return {mode:opts.mode,client,endpoint,config,childEnv};
}
function publicPlan(plan){
  return {mode:plan.mode,client:plan.client,endpoint:plan.endpoint,controlPlane:'https://api.openai.com',
    health:'127.0.0.1:0',requiresRuntimeKey:true,changesExistingTransport:false};
}
function validateHealth(body){
  return body&&body.status==='ok'&&body.service==='MCP Hotplug Gateway'&&
    Array.isArray(body.externalTools)&&['all_tools','call_tool','call_tools'].every(t=>body.externalTools.includes(t));
}
function checkGateway(endpoint){
  const url=new URL(endpoint);
  url.pathname='/__manager/health';
  return new Promise((resolve,reject)=>{
    const req=http.get(url,{timeout:3000,agent:false},res=>{
      let text='';
      res.setEncoding('utf8');
      res.on('data',chunk=>{text+=chunk;if(text.length>16384)req.destroy(Error('Gateway health response too large.'));});
      res.on('error',reject);
      res.on('end',()=>{
        try{if(res.statusCode!==200||!validateHealth(JSON.parse(text)))throw Error('Unexpected gateway identity.');resolve();}
        catch(_){reject(Error('Selected endpoint did not identify as the three-tool Hotplug gateway.'));}
      });
    });
    req.on('timeout',()=>req.destroy(Error('Gateway health check timed out.')));
    req.on('error',reject);
  });
}
async function execute(plan,{health=checkGateway,makeTemp=()=>fs.mkdtempSync(path.join(os.tmpdir(),'hotplug-tunnel-')),write=fs.writeFileSync,remove=dir=>fs.rmSync(dir,{recursive:true,force:true}),spawn=cp.spawn,signals=process,output=console.log}={}){
  if(plan.mode==='plan'){output(JSON.stringify(publicPlan(plan),null,2));return 0;}
  await health(plan.endpoint);
  const dir=makeTemp();
  try{
    const configPath=path.join(dir,'config.yaml');
    write(configPath,plan.config,{encoding:'utf8',mode:0o600,flag:'wx'});
    // Only non-secret config path appears in argv. The official runtime alone
    // gets the restricted API key. No shell, no admin operations.
    const argv=[plan.mode,'--config',configPath,...(plan.mode==='doctor'?['--explain']:[])];
    return await new Promise((resolve,reject)=>{
      let child;
      let finished=false;
      const onSignal=()=>{if(child&&!finished)try{child.kill();}catch(_){}};
      const cleanup=()=>{signals.removeListener('SIGINT',onSignal);signals.removeListener('SIGTERM',onSignal);};
      try{child=spawn(plan.client,argv,{env:plan.childEnv,shell:false,stdio:'inherit',windowsHide:false,cwd:dir});}
      catch(e){reject(e);return;}
      signals.on('SIGINT',onSignal);signals.on('SIGTERM',onSignal);
      child.once('error',()=>{finished=true;cleanup();reject(Error('Official tunnel-client failed to start.'));});
      child.once('exit',(code,signal)=>{finished=true;cleanup();resolve(code===null?(signal?130:1):code);});
    });
  }finally{remove(dir);}
}
async function main(){
  try{const plan=createPlan(parseArgs(process.argv.slice(2)),process.env);process.exitCode=await execute(plan);}
  catch(e){console.error('Hotplug tunnel: '+String(e.message||e));process.exitCode=1;}
}
module.exports={parseArgs,createPlan,publicPlan,validateHealth,execute};
if(require.main===module)main();
