'use strict';

const MODERN_VERSION = '2026-07-28';
const LEGACY_VERSIONS = new Set(['2025-11-25','2025-06-18','2025-03-26','2024-11-05']);
const SUPPORTED_VERSIONS = [MODERN_VERSION,...LEGACY_VERSIONS];
const VERSION_KEY='io.modelcontextprotocol/protocolVersion';
const CAPABILITIES_KEY='io.modelcontextprotocol/clientCapabilities';
const SERVER_INFO_KEY='io.modelcontextprotocol/serverInfo';
const SAFE_ROUTE_PROBES=new Set(['server/discover','initialize','tools/list','resources/list','prompts/list','ping']);
const SAFE_RETRIES=new Set(['server/discover','tools/list','resources/list','prompts/list','ping']);
const object=v=>v!==null&&typeof v==='object'&&!Array.isArray(v);
function readMeta(message){
  const meta=object(message&&message.params)&&object(message.params._meta)?message.params._meta:{};
  return {version:typeof meta[VERSION_KEY]==='string'?meta[VERSION_KEY]:'',hasCapabilities:object(meta[CAPABILITIES_KEY])};
}
function modernResult(result,serverInfo){
  if(!object(result))return result;
  return {...result,resultType:result.resultType||'complete',_meta:{...(object(result._meta)?result._meta:{}),[SERVER_INFO_KEY]:serverInfo}};
}
function discoverResult(serverInfo,instructions,capabilities={tools:{}}){
  return modernResult({supportedVersions:SUPPORTED_VERSIONS,capabilities,instructions,ttlMs:3600000,cacheScope:'private'},serverInfo);
}
function classifyDiscovery(response){
  const result=response&&response.data&&response.data.result;
  const error=response&&response.data&&response.data.error;
  if(response&&response.ok&&object(result)&&Array.isArray(result.supportedVersions)){
    if(result.supportedVersions.includes(MODERN_VERSION)&&(!result.resultType||result.resultType==='complete'))return {mode:'modern'};
    if(result.supportedVersions.some(v=>LEGACY_VERSIONS.has(v)))return {mode:'legacy'};
    return {mode:'error',message:'No mutually supported MCP protocol version.'};
  }
  if(error&&error.code===-32022){
    const versions=error.data&&error.data.supported;
    if(Array.isArray(versions)&&versions.some(v=>LEGACY_VERSIONS.has(v))&&!versions.includes(MODERN_VERSION))return {mode:'legacy'};
    return {mode:'error',message:'Upstream rejected the modern MCP version; no compatible modern revision was negotiated.'};
  }
  if(error&&[-32020,-32021].includes(error.code))return {mode:'error',message:'Upstream rejected modern request metadata or capability.'};
  if(response&&[401,403].includes(Number(response.status)))return {mode:'error',message:'Upstream discovery was not authorized.'};
  return {mode:'legacy'};
}
function namedParameter(method,params){
  if(!object(params))return null;
  if(method==='tools/call'||method==='prompts/get')return 'name';
  if(method==='resources/read')return 'uri';
  if(['tasks/get','tasks/update','tasks/cancel'].includes(method))return 'taskId';
  return null;
}
function decodeHeader(value){
  if(typeof value!=='string')return null;
  if(!value.startsWith('=?base64?')||!value.endsWith('?='))return /^[\x20-\x7e\t]*$/.test(value)?value:null;
  const encoded=value.slice(9,-2);
  if(!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded))return null;
  const bytes=Buffer.from(encoded,'base64');
  if(bytes.toString('base64')!==encoded)return null;
  const decoded=bytes.toString('utf8');
  return Buffer.from(decoded,'utf8').equals(bytes)?decoded:null;
}
function normalizeToolResult(result,modern){
  if(!modern||!object(result))return result;
  if(result.resultType&&result.resultType!=='complete'){
    const msg='Upstream returned '+result.resultType+'; Hotplug has not negotiated support for this continuation. The tool was not automatically retried.';
    return {isError:true,content:[{type:'text',text:msg}],structuredContent:{code:'UNSUPPORTED_UPSTREAM_CONTINUATION',result_type:String(result.resultType)}};
  }
  const out={...result};delete out.resultType;
  if(object(out._meta)){
    out._meta={...out._meta};delete out._meta[SERVER_INFO_KEY];
    if(!Object.keys(out._meta).length)delete out._meta;
  }
  return out;
}
function allowsOrigin(origin,allowedOrigins=''){
  if(origin===undefined)return true;
  if(typeof origin!=='string'||origin==='null'||!origin)return false;
  try{
    const parsed=new URL(origin);
    if(!['http:','https:'].includes(parsed.protocol)||parsed.origin!==origin)return false;
    if(['localhost','127.0.0.1','[::1]'].includes(parsed.hostname))return true;
    return String(allowedOrigins).split(',').map(v=>v.trim()).filter(Boolean).includes(parsed.origin);
  }catch(_){return false;}
}
module.exports={MODERN_VERSION,LEGACY_VERSIONS,SUPPORTED_VERSIONS,readMeta,modernResult,discoverResult,classifyDiscovery,namedParameter,decodeHeader,normalizeToolResult,allowsOrigin,
  canRace:method=>SAFE_ROUTE_PROBES.has(method),canRetry:method=>SAFE_RETRIES.has(method)};
