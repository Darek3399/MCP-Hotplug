'use strict';

const { encodeToon } = require('./hotplug-discovery');
const crypto=require('node:crypto');
const {validate}=require('./hotplug-schema-validator');
const EXT='io.modelcontextprotocol/tasks';
const CAPABILITIES={tools:{},extensions:{[EXT]:{}}};
const REQUIRED={requiredCapabilities:{extensions:{[EXT]:{}}}};
const TASK_GET='@hotplug/task/get';
const TASK_CANCEL='@hotplug/task/cancel';
const MODE_SCHEMA={type:'string',enum:['sync','async'],description:'Default sync. Explicit async starts a bounded gateway-local task. With the MCP Tasks capability returns a native task; otherwise send one call_tools item with tool_id @hotplug/task/get or @hotplug/task/cancel and arguments {task_id: ...}. Cancelling does not undo dispatched work.'};
const isObject=v=>v!==null&&typeof v==='object'&&!Array.isArray(v);
function supports(params){
  const meta=params&&params._meta;
  const extensions=meta&&meta['io.modelcontextprotocol/clientCapabilities']&&meta['io.modelcontextprotocol/clientCapabilities'].extensions;
  return isObject(extensions)&&Object.prototype.hasOwnProperty.call(extensions,EXT)&&isObject(extensions[EXT]);
}
function fault(code,message,data){return Object.assign(new Error(message),{code,data});}
function failure(code,message){const data={code,message};return {isError:true,content:[{type:'text',text:encodeToon(data)}],structuredContent:data};}
function textResult(value,attachments=[]){return {content:[{type:'text',text:encodeToon(value)},...attachments],structuredContent:value};}
function cleanError(error){return String(error&&error.message||error||'Task failed').replace(/Bearer\s+\S+/gi,'Bearer [REDACTED]').replace(/[\r\n]+/g,' ').slice(0,320);}
class TaskStore {
  constructor({now=Date.now,random=()=>crypto.randomBytes(32).toString('hex'),maxActive=4,maxRecords=32,ttlMs=3600000,maxResultChars=4*1024*1024}={}){
    this.now=now;this.random=random;this.maxActive=maxActive;this.maxRecords=maxRecords;this.ttlMs=ttlMs;this.maxResultChars=maxResultChars;this.records=new Map();
  }
  prune(){
    for(const [id,r] of this.records)
      if(r.status!=='working'&&this.now()>=r.created+this.ttlMs)this.records.delete(id);
  }
  lookup(id){
    this.prune();
    if(typeof id!=='string'||!/^[a-f0-9]{64}$/.test(id)||!this.records.has(id))throw fault(-32602,'Task not found or expired.');
    return this.records.get(id);
  }
  snapshot(r,includeResult=true){
    return {taskId:r.id,status:r.status,createdAt:new Date(r.created).toISOString(),lastUpdatedAt:new Date(r.updated).toISOString(),ttlMs:this.ttlMs,pollIntervalMs:1000,
      ...(r.message?{statusMessage:r.message}:{}),
      ...(includeResult&&r.status==='completed'?{result:r.result}:{}),
      ...(includeResult&&r.status==='failed'?{error:r.error}:{})};
  }
  create(run){
    this.prune();
    if(this.records.size>=this.maxRecords||[...this.records.values()].filter(r=>r.status==='working').length>=this.maxActive)
      throw fault(-32000,'Task capacity reached. No work was dispatched.');
    const id=this.random();
    if(typeof id!=='string'||!/^[a-f0-9]{64}$/.test(id)||this.records.has(id))throw fault(-32603,'Unable to allocate a task ID.');
    const r={id,created:this.now(),updated:this.now(),status:'working',started:false,cancelRequested:false};
    this.records.set(id,r);
    const initial=this.snapshot(r,false);
    r.done=Promise.resolve().then(async()=>{
      if(r.cancelRequested){r.status='cancelled';r.message='Cancelled before dispatch.';return;}
      r.started=true;
      try{
        let result=await run(()=>r.cancelRequested);
        if(!isObject(result))result=failure('INVALID_RESULT','The tool returned an invalid result; it was not retried.');
        if(JSON.stringify(result).length>this.maxResultChars)
          result=failure('TASK_RESULT_TOO_LARGE','The call completed but its result exceeded the task storage limit. Do not retry automatically.');
        r.result=result;r.status='completed';
        if(r.cancelRequested)r.message='Cancellation requested; already dispatched work was allowed to finish. Inspect the result for skipped items.';
      }catch(error){
        r.status='failed';r.error={code:-32603,message:cleanError(error)};
      }
    }).finally(()=>{r.updated=this.now();});
    return initial;
  }
  get(id){return this.snapshot(this.lookup(id));}
  cancel(id){
    const r=this.lookup(id);
    if(r.status==='working'){
      r.cancelRequested=true;r.updated=this.now();
      r.message=r.started?'Cancellation requested; in-flight operations cannot be assumed cancelled.':'Cancellation requested before dispatch.';
    }
  }
  update(id,responses){
    this.lookup(id);
    if(!isObject(responses))throw fault(-32602,'inputResponses must be an object.');
    // Local batch tasks never request sampling or elicitation. Unknown keys are ignored.
  }
}
function createService(dispatcher,{store=new TaskStore()}={}){
  return {
    store,
    start(args,schema,params,modern){
      const errors=validate(schema,args);
      if(errors.length)return failure('INVALID_ARGUMENTS',errors.join('; '));
      // Task control is immediate; do not defer polling/cancellation of
      // other tasks or create chains of nested task results.
      if(args.calls.some(item=>String(item.tool_id||'').trim().startsWith('@hotplug/task/')))
        return failure('INVALID_ARGUMENTS','Task status/cancel operations must use a synchronous call or batch.');
      try{
        // Clone request data before deferring it. Each item still goes through
        // the normal dispatcher and current router permission/revision checks.
        const request=JSON.parse(JSON.stringify(args));
        const task=store.create(isCancelled=>dispatcher.callBatch({calls:request.calls,catalogRevision:request.catalog_revision,
          mode:request.mode,stopOnError:request.stop_on_error,isCancelled}));
        return modern&&supports(params)?{resultType:'task',...task}:textResult({task,task_id:task.taskId,
          instructions:'Poll using call_tools with calls: [{tool_id: "@hotplug/task/get", arguments: {task_id: ...}}]. Cancel using @hotplug/task/cancel. Do not repeat the original call.'});
      }catch(e){return failure('TASK_START_FAILED',cleanError(e));}
    },
    fallback(toolId,args){
      if(toolId!==TASK_GET&&toolId!==TASK_CANCEL)return null;
      if(!isObject(args)||Object.keys(args).some(k=>k!=='task_id'))return failure('INVALID_ARGUMENTS','Supply only task_id.');
      try{
        if(toolId===TASK_CANCEL){store.cancel(args.task_id);return textResult({acknowledged:true,task_id:args.task_id});}
        const task=store.get(args.task_id);
        const attachments=task.result&&Array.isArray(task.result.content)?task.result.content.filter(b=>b&&b.type!=='text'):[];
        return textResult(task,attachments);
      }catch(e){return failure('TASK_NOT_FOUND',cleanError(e));}
    },
    native(method,params,modern){
      if(!modern)throw fault(-32601,'Method not found: '+method);
      if(!supports(params))throw fault(-32021,'Missing required client capability',REQUIRED);
      const p=isObject(params)?params:{};
      if(method==='tasks/get')return store.get(p.taskId);
      if(method==='tasks/cancel'){store.cancel(p.taskId);return {};}
      if(method==='tasks/update'){store.update(p.taskId,p.inputResponses);return {};}
      throw fault(-32601,'Method not found: '+method);
    }
  };
}
module.exports={TaskStore,createService,MODE_SCHEMA,CAPABILITIES,supports,TASK_GET,TASK_CANCEL};
