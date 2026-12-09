#!/usr/bin/env node
'use strict';
[process.stdin, process.stdout, process.stderr].forEach(s => { if (s && typeof s.on === 'function') s.on('error', () => {}); });

const http = require('node:http');
const crypto = require('node:crypto');
const { URL } = require('node:url');
const { HotplugRouterClient } = require('./hotplug-router-client');
const { ToolCatalogManager } = require('./hotplug-catalog-manager');
const { HotplugToolDispatcher } = require('./hotplug-tool-dispatcher');
const discovery = require('./hotplug-discovery');
const protocol = require('./hotplug-protocol');
const tasks = require('./hotplug-tasks');
const skills = require('./hotplug-skills');
const apps = require('./hotplug-apps');

const MODERN_PROTOCOL_VERSION = '2026-07-28';
const LEGACY_PROTOCOL_VERSIONS = new Set(['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']);
const SERVER_INFO = { name: 'MCP Hotplug Gateway', version: '0.9.1' };
const MAX_BODY_BYTES = 64 * 1024 * 1024;
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;

function parseArgs(argv) {
  const result = {
    listen: '127.0.0.1',
    port: 8004,
    router: 'http://127.0.0.1:8001/mcp'
  };
  for (let i = 2; i < argv.length; i++) {
    const key = argv[i];
    const value = argv[i + 1];
    if (key === '--listen' && value) { result.listen = value; i++; }
    else if (key === '--port' && value) { result.port = Number(value); i++; }
    else if (key === '--router' && value) { result.router = value; i++; }
  }
  return result;
}

function readRequestBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    request.on('data', chunk => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('Payload Too Large'), { statusCode: 413 }));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    request.on('error', reject);
  });
}

function sanitizeTraceText(text, maxLen = 360) {
  return String(text || '')
    .replace(/(Bearer\s+)[^\s,;]+/gi, '$1[REDACTED]')
    .replace(/github_pat_[A-Za-z0-9_]+/gi, '[REDACTED]')
    .replace(/\bgh[pousr]_[A-Za-z0-9_]+\b/gi, '[REDACTED]')
    .replace(/((?:authorization|token|secret|api[_-]?key)\s*[:=]\s*)[^\s,;]+/gi, '$1[REDACTED]')
    .replace(/([?&](?:access_token|token|api[_-]?key|secret|authorization)=)[^&\s]+/gi, '$1[REDACTED]')
    .replace(/[\r\n\t]+/g, ' ')
    .slice(0, maxLen);
}

function sendJson(response, statusCode, payload, headers = {}) {
  if (statusCode >= 400 || (payload && payload.error)) {
    const errObj = payload && payload.error;
    const msg = typeof errObj === 'string'
      ? errObj
      : (errObj && typeof errObj === 'object' ? (String(errObj.code ?? '') + ' ' + String(errObj.message || '')).trim() : ('HTTP ' + statusCode));
    logGatewayFailure('http-' + statusCode, msg);
  }
  const body = JSON.stringify(payload);
  response.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...headers
  });
  response.end(body);
}

function rpcError(id, code, message, data) {
  return {
    jsonrpc: '2.0',
    id: id === undefined ? null : id,
    error: {
      code,
      message,
      ...(data === undefined ? {} : { data })
    }
  };
}

function logGatewayFailure(method, error) {
  const detail = sanitizeTraceText(error instanceof Error ? error.message : error, 320);
  process.stderr.write('[MCPHOTPLUG-GATEWAY-FAILURE] method=' + String(method) + ' ' + detail + '\n');
}

function textResult(value) {
  const serialized = discovery.encodeToon(value);
  return {
    content: [{ type: 'text', text: serialized }],
    structuredContent: value
  };
}

function getModernProtocolVersion(request, rpcMessage) {
  const headerVersion = String(request.headers['mcp-protocol-version'] || '').trim();
  const params = rpcMessage && rpcMessage.params && typeof rpcMessage.params === 'object'
    ? rpcMessage.params
    : {};
  const requestMeta = params._meta && typeof params._meta === 'object' ? params._meta : {};
  const metaVersion = String(requestMeta['io.modelcontextprotocol/protocolVersion'] || '').trim();
  const clientCapabilities = requestMeta['io.modelcontextprotocol/clientCapabilities'];
  const hasClientCapabilities = clientCapabilities !== null &&
    typeof clientCapabilities === 'object' && !Array.isArray(clientCapabilities);

  if (headerVersion && metaVersion && headerVersion !== metaVersion) {
    return { error: 'MCP-Protocol-Version header does not match request _meta protocolVersion.' };
  }

  return {
    version: metaVersion || headerVersion,
    headerVersion,
    metaVersion,
    requestMeta,
    hasClientCapabilities
  };
}

function withModernResultMetadata(result) {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return result;
  const existingMeta = result._meta && typeof result._meta === 'object' && !Array.isArray(result._meta)
    ? result._meta
    : {};
  return {
    ...result,
    resultType: result.resultType || 'complete',
    _meta: {
      ...existingMeta,
      'io.modelcontextprotocol/serverInfo': SERVER_INFO
    }
  };
}

function sendUnsupportedModernVersion(response, id, requestedVersion) {
  sendJson(response, 400, rpcError(
    id,
    -32022,
    'Unsupported protocol version.',
    {
      supported: protocol.SUPPORTED_VERSIONS,
      requested: requestedVersion || null
    }
  ), { 'MCP-Protocol-Version': MODERN_PROTOCOL_VERSION });
}

const { TOOLS, executeBatch, summarizeServers, buildPublicTools, buildInstructions } = require('./hotplug-public-tools');

const options = parseArgs(process.argv);
const routerClient = new HotplugRouterClient(options.router);
const catalogManager = new ToolCatalogManager(routerClient);
const dispatcher = new HotplugToolDispatcher(routerClient, catalogManager);
const taskService = tasks.createService(dispatcher);
const skillRegistry = skills.createDefaultRegistry({onWarning:msg=>process.stderr.write('[MCPHOTPLUG-SKILLS] '+msg+'\n')});
dispatcher.localToolHandler = (toolId,args) => taskService.fallback(toolId,args) || skills.fallback(skillRegistry,toolId,args);
const appRegistry = apps.createDefaultRegistry();
const sessions = new Map();

async function fetchServerStatesSafe() {
  try {
    const res = await routerClient.getServerStates(1500);
    return Array.isArray(res && res.servers) ? res.servers : null;
  } catch (_) {
    return null;
  }
}

function traceGateway(msg) {
  routerClient.sendTrace('[Gateway] ' + sanitizeTraceText(msg, 420));
}

function summarizeAllToolsArgs(args) {
  const parts = [];
  if (args.tool_id) parts.push('tool_id=' + String(args.tool_id));
  if (args.path) parts.push('path=' + String(args.path));
  if (Array.isArray(args.paths) && args.paths.length) parts.push('paths=[' + args.paths.slice(0, 4).join(',') + (args.paths.length > 4 ? ',...' : '') + ']');
  if (args.search) parts.push('search=' + JSON.stringify(String(args.search)));
  if (args.format) parts.push('format=' + String(args.format));
  return parts.length ? parts.join(' ') : '{}';
}

function summarizeCallToolsArgs(args) {
  const calls = Array.isArray(args.calls) ? args.calls : [];
  const mode = args.mode || 'sequential';
  const ids = calls.slice(0, 6).map(c => String(c && c.tool_id || '?'));
  const tail = calls.length > 6 ? ', +' + (calls.length - 6) + ' more' : '';
  return `mode=${mode} count=${calls.length} [${ids.join(', ')}${tail}]`;
}

function touchSession(sessionId) {
  if (!sessionId) return null;
  const session = sessions.get(sessionId);
  if (!session) return null;
  session.lastActivity = Date.now();
  return session;
}

function pruneSessions() {
  const cutoff = Date.now() - SESSION_TTL_MS;
  for (const [id, session] of sessions) {
    if (session.lastActivity < cutoff) sessions.delete(id);
  }
}

async function handleToolCall(params, modern = false, sessionTag = '-') {
  const args = params && params.arguments && typeof params.arguments === 'object'
    ? params.arguments
    : {};
  const started = Date.now();

  if (params.name === 'all_tools') {
    const reqSummary = summarizeAllToolsArgs(args);
    const snapshot = await catalogManager.getSnapshot(args);
    const elapsed = Date.now() - started;
    if (snapshot && snapshot.status === 'stale') {
      logGatewayFailure('all_tools-stale', snapshot.refresh_error || 'stale catalog returned');
    }
    const serverBrief = Array.isArray(snapshot && snapshot.servers)
      ? ' servers=[' + snapshot.servers.filter(s => s.status !== 'disabled').map(s => s.id + ':' + s.status + '(' + s.tools_enabled + ')').join(',') + ']'
      : '';
    const toolsCount = Array.isArray(snapshot && snapshot.tools) ? ' tools=' + snapshot.tools.length : '';
    traceGateway(`all_tools(${reqSummary}) sid=${sessionTag} -> status=${snapshot && snapshot.status || 'ok'}${serverBrief}${toolsCount} (${elapsed}ms)`);
    return textResult(snapshot);
  }

  if (params.name === 'call_tools') {
    const reqSummary = summarizeCallToolsArgs(args);
    traceGateway(`call_tools START ${reqSummary} sid=${sessionTag}`);
    const batchResult = await executeBatch(dispatcher, taskService, args, params, modern);
    const elapsed = Date.now() - started;
    const sc = batchResult && batchResult.structuredContent;
    if (sc && typeof sc.total === 'number') {
      const failedItems = Array.isArray(sc.results)
        ? sc.results.filter(r => !r.ok).map(r => r.tool_id + ':' + (r.result && r.result.code ? r.result.code : 'err')).slice(0, 3)
        : [];
      const failSuffix = failedItems.length ? ' fails=[' + failedItems.join(', ') + ']' : '';
      traceGateway(`call_tools DONE sid=${sessionTag} ok=${sc.succeeded}/${sc.total} failed=${sc.failed} skipped=${sc.skipped}${failSuffix} (${elapsed}ms)`);
    } else {
      traceGateway(`call_tools DONE sid=${sessionTag} isError=${Boolean(batchResult && batchResult.isError)} (${elapsed}ms)`);
    }
    return batchResult;
  }

  traceGateway(`tools/call UNKNOWN name=${String(params.name || '')} sid=${sessionTag}`);
  return {
    isError: true,
    content: [{ type: 'text', text: 'Unknown Hotplug tool: ' + String(params.name || '') }]
  };
}

async function handleRpc(request, response, rpcMessage) {
  const rpcStarted = Date.now();
  const sessionId = String(request.headers['mcp-session-id'] || '');
  const sessionTag = sessionId ? sessionId.slice(0, 8) : 'none';
  const session = sessionId ? touchSession(sessionId) : null;
  const requestVersion = getModernProtocolVersion(request, rpcMessage);

  if (requestVersion.error) {
    traceGateway(`RPC ${rpcMessage.method} sid=${sessionTag} -> 400 ${requestVersion.error}`);
    sendJson(response, 400, rpcError(rpcMessage.id, -32020, requestVersion.error));
    return;
  }

  const requestedVersion = requestVersion.version;
  const isDiscover = rpcMessage.method === 'server/discover';
  const isModern = isDiscover || requestedVersion === MODERN_PROTOCOL_VERSION;

  if (requestedVersion && requestedVersion !== MODERN_PROTOCOL_VERSION &&
      !LEGACY_PROTOCOL_VERSIONS.has(requestedVersion)) {
    traceGateway(`RPC ${rpcMessage.method} sid=${sessionTag} -> 400 unsupported version=${requestedVersion}`);
    sendUnsupportedModernVersion(response, rpcMessage.id, requestedVersion);
    return;
  }

  if (isModern && requestedVersion !== MODERN_PROTOCOL_VERSION) {
    traceGateway(`RPC ${rpcMessage.method} sid=${sessionTag} -> 400 modern mismatch version=${requestedVersion}`);
    sendUnsupportedModernVersion(response, rpcMessage.id, requestedVersion);
    return;
  }

  if (isModern) {
    if (!requestVersion.headerVersion || !requestVersion.metaVersion ||
        !requestVersion.hasClientCapabilities) {
      traceGateway(`RPC ${rpcMessage.method} sid=${sessionTag} -> 400 missing modern metadata`);
      sendJson(response, 400, rpcError(
        rpcMessage.id,
        -32020,
        'Modern requests must include MCP-Protocol-Version and params._meta protocolVersion and clientCapabilities.'
      ));
      return;
    }

    const methodHeader = String(request.headers['mcp-method'] || '').trim();
    if (!methodHeader || methodHeader !== rpcMessage.method) {
      traceGateway(`RPC ${rpcMessage.method} sid=${sessionTag} -> 400 Mcp-Method mismatch (${methodHeader})`);
      sendJson(response, 400, rpcError(
        rpcMessage.id,
        -32020,
        'Mcp-Method header is missing or does not match the JSON-RPC method.'
      ));
      return;
    }

    const namedParam = protocol.namedParameter(rpcMessage.method, rpcMessage.params || {});
    if (namedParam) {
      const namedMethodValue = String((rpcMessage.params && rpcMessage.params[namedParam]) || '');
      const nameHeader = protocol.decodeHeader(request.headers['mcp-name']);
      if (!namedMethodValue || !nameHeader || nameHeader !== namedMethodValue) {
        traceGateway(`RPC ${rpcMessage.method} sid=${sessionTag} -> 400 Mcp-Name mismatch`);
        sendJson(response, 400, rpcError(
          rpcMessage.id,
          -32020,
          'Mcp-Name header is missing or does not match the named request parameter.'
        ));
        return;
      }
    }
  }

  let effectiveSession = session;
  if (!isModern && !effectiveSession && rpcMessage.method !== 'initialize') {
    const recoveredVersion = (requestedVersion && LEGACY_PROTOCOL_VERSIONS.has(requestedVersion))
      ? requestedVersion
      : '2025-06-18';
    effectiveSession = {
      createdAt: Date.now(),
      lastActivity: Date.now(),
      protocolVersion: recoveredVersion
    };
    if (sessionId) sessions.set(sessionId, effectiveSession);
    traceGateway(`Session auto-recovered sid=${sessionTag} proto=${recoveredVersion} method=${rpcMessage.method}`);
  }

  if (!isModern && effectiveSession && requestedVersion &&
      LEGACY_PROTOCOL_VERSIONS.has(requestedVersion) &&
      requestedVersion !== effectiveSession.protocolVersion) {
    effectiveSession.protocolVersion = requestedVersion;
  }

  if (!isModern && rpcMessage.id === undefined && rpcMessage.method === 'notifications/initialized') {
    traceGateway(`RPC notifications/initialized sid=${sessionTag} -> 202`);
    response.writeHead(202, { 'Cache-Control': 'no-store' });
    response.end();
    return;
  }

  if (rpcMessage.id === undefined || rpcMessage.id === null) {
    response.writeHead(202, { 'Cache-Control': 'no-store' });
    response.end();
    return;
  }

  let result;
  let responseSessionId = isModern ? null : (sessionId || null);
  let negotiatedLegacyVersion = effectiveSession ? effectiveSession.protocolVersion : '2025-06-18';

  switch (rpcMessage.method) {
    case 'server/discover': {
      const metaVersion = requestedVersion;
      if (!metaVersion) {
        sendJson(response, 400, rpcError(
          rpcMessage.id,
          -32602,
          'server/discover requires params._meta.io.modelcontextprotocol/protocolVersion.'
        ));
        return;
      }

      const liveServers = await fetchServerStatesSafe();
      result = {
        resultType: 'complete',
        supportedVersions: [...LEGACY_PROTOCOL_VERSIONS, MODERN_PROTOCOL_VERSION],
        capabilities: apps.capabilities(skills.capabilities(tasks.CAPABILITIES,skillRegistry),appRegistry),
        _meta: { 'io.modelcontextprotocol/serverInfo': SERVER_INFO },
        instructions: buildInstructions(liveServers),
        ttlMs: 60000,
        cacheScope: 'private'
      };
      traceGateway(`RPC server/discover proto=${metaVersion} -> 200 (${Date.now() - rpcStarted}ms)`);
      break;
    }

    case 'initialize': {
      if (isModern) {
        sendJson(response, 404, rpcError(rpcMessage.id, -32601, 'Method not found: initialize'),
          { 'MCP-Protocol-Version': MODERN_PROTOCOL_VERSION });
        return;
      }
      const requestedLegacyVersion = String(
        (rpcMessage.params && rpcMessage.params.protocolVersion) || ''
      ).trim();

      if (requestedLegacyVersion === MODERN_PROTOCOL_VERSION) {
        sendJson(response, 400, rpcError(
          rpcMessage.id,
          -32022,
          'This version uses per-request metadata and server/discover, not initialize.',
          { supported: [MODERN_PROTOCOL_VERSION], requested: requestedLegacyVersion }
        ));
        return;
      }

      if (requestVersion.headerVersion && requestedLegacyVersion &&
          requestVersion.headerVersion !== requestedLegacyVersion) {
        sendJson(response, 400, rpcError(
          rpcMessage.id,
          -32602,
          'MCP-Protocol-Version header does not match initialize params.protocolVersion.'
        ));
        return;
      }

      const selectedVersion = (requestedLegacyVersion && LEGACY_PROTOCOL_VERSIONS.has(requestedLegacyVersion))
        ? requestedLegacyVersion
        : '2025-06-18';

      negotiatedLegacyVersion = selectedVersion;
      responseSessionId = crypto.randomUUID();
      sessions.set(responseSessionId, {
        createdAt: Date.now(),
        lastActivity: Date.now(),
        protocolVersion: selectedVersion
      });

      const liveServers = await fetchServerStatesSafe();
      const clientName = rpcMessage.params && rpcMessage.params.clientInfo && rpcMessage.params.clientInfo.name
        ? String(rpcMessage.params.clientInfo.name)
        : 'unknown';
      traceGateway(`RPC initialize client=${clientName} proto=${selectedVersion} newSid=${responseSessionId.slice(0, 8)} (${Date.now() - rpcStarted}ms)`);

      result = {
        protocolVersion: selectedVersion,
        capabilities: apps.capabilities({ tools: {}, resources: {} },appRegistry),
        serverInfo: SERVER_INFO,
        instructions: buildInstructions(liveServers)
      };
      break;
    }

    case 'tools/list': {
      const liveServers = await fetchServerStatesSafe();
      const summary = summarizeServers(liveServers);
      result = { tools: apps.decorateTools(buildPublicTools(liveServers), appRegistry) };
      if (isModern) {
        result.ttlMs = 60000;
        result.cacheScope = 'private';
      }
      const srvTag = summary ? ` enabled=${summary.enabledCount} disabled=${summary.disabledCount}` : '';
      traceGateway(`RPC tools/list sid=${sessionTag} modern=${isModern} count=${result.tools.length}${srvTag} (${Date.now() - rpcStarted}ms)`);
      break;
    }

    case 'skills/list':
    case 'skills/get':
    case 'resources/list':
    case 'resources/read':
    case 'resources/templates/list':
    case 'resources/directory/read':
      try {
        if (!isModern && (rpcMessage.method.startsWith('skills/') || rpcMessage.method === 'resources/directory/read'))
          throw Object.assign(new Error('Method not found: '+rpcMessage.method),{code:-32601});
        result = apps.handle(appRegistry,skillRegistry,rpcMessage.method,rpcMessage.params || {});
        if (!isModern) { delete result.ttlMs; delete result.cacheScope; }
        traceGateway(`RPC ${rpcMessage.method} sid=${sessionTag} -> 200 (${Date.now() - rpcStarted}ms)`);
      } catch (error) {
        sendJson(response,isModern?(error.code===-32601?404:400):200,
          rpcError(rpcMessage.id,Number.isInteger(error.code)?error.code:-32603,error.message),
          isModern?{'MCP-Protocol-Version':MODERN_PROTOCOL_VERSION}:{});
        return;
      }
      break;

    case 'tasks/get':
    case 'tasks/update':
    case 'tasks/cancel':
      try {
        result = taskService.native(rpcMessage.method, rpcMessage.params, isModern);
        traceGateway(`RPC ${rpcMessage.method} sid=${sessionTag} -> 200 (${Date.now() - rpcStarted}ms)`);
      } catch (error) {
        sendJson(response, isModern ? (error.code === -32601 ? 404 : 400) : 200,
          rpcError(rpcMessage.id, Number.isInteger(error.code) ? error.code : -32603, error.message, error.data),
          isModern ? {'MCP-Protocol-Version': MODERN_PROTOCOL_VERSION} : {});
        return;
      }
      break;

    case 'tools/call':
      try {
        result = await handleToolCall(rpcMessage.params || {}, isModern, sessionTag);
      } catch (error) {
        logGatewayFailure('tools/call', error);
        result = {
          isError: true,
          content: [{
            type: 'text',
            text: 'Hotplug tool execution failed: ' +
              (error instanceof Error ? error.message : String(error))
          }]
        };
      }
      break;

    case 'ping':
      if (isModern) {
        sendJson(response, 404, rpcError(rpcMessage.id, -32601, 'Method not found: ping'),
          { 'MCP-Protocol-Version': MODERN_PROTOCOL_VERSION });
        return;
      }
      result = {};
      break;

    default:
      sendJson(response, isModern ? 404 : 200, rpcError(rpcMessage.id, -32601, 'Method not found: ' + rpcMessage.method),
        {
          ...(responseSessionId ? { 'Mcp-Session-Id': responseSessionId } : {}),
          ...(isModern ? { 'MCP-Protocol-Version': MODERN_PROTOCOL_VERSION } : {})
        });
      return;
  }

  if (isModern && rpcMessage.method === 'server/discover') {
    result.ttlMs = 60000;
    result.cacheScope = 'private';
  }

  const responseResult = isModern ? withModernResultMetadata(result) : result;
  const responseHeaders = isModern
    ? { 'MCP-Protocol-Version': MODERN_PROTOCOL_VERSION }
    : (responseSessionId
      ? { 'Mcp-Session-Id': responseSessionId, 'MCP-Protocol-Version': negotiatedLegacyVersion }
      : {});

  sendJson(response, 200, {
    jsonrpc: '2.0',
    id: rpcMessage.id,
    result: responseResult
  }, responseHeaders);
}

const server = http.createServer(async (request, response) => {
  pruneSessions();
  try {
    const requestUrl = new URL(request.url || '/', 'http://' + (request.headers.host || '127.0.0.1'));
    const pathname = requestUrl.pathname;

    if (request.method === 'GET' && pathname === '/__manager/health') {
      sendJson(response, 200, {
        status: 'ok',
        service: 'MCP Hotplug Gateway',
        protocolVersion: MODERN_PROTOCOL_VERSION,
        supportedProtocolVersions: [MODERN_PROTOCOL_VERSION, ...LEGACY_PROTOCOL_VERSIONS],
        externalTools: TOOLS.map(tool => tool.name),
        catalogRevision: String(catalogManager.revision),
        catalogMode: 'poll-manager-cache'
      });
      return;
    }

    if (pathname !== '/mcp') {
      sendJson(response, 404, { error: 'Not Found' });
      return;
    }

    if (!protocol.allowsOrigin(request.headers.origin, process.env.MCPHOTPLUG_ALLOWED_ORIGINS || '')) {
      sendJson(response, 403, { error: 'Origin not allowed.' });
      return;
    }

    if (request.method === 'GET') {
      traceGateway('HTTP GET /mcp -> 405 (SSE probe rejected, POST only)');
      response.writeHead(405, {
        'Allow': 'POST, DELETE',
        'Cache-Control': 'no-store'
      });
      response.end();
      return;
    }

    if (request.method === 'DELETE') {
      if (request.headers['mcp-protocol-version'] === MODERN_PROTOCOL_VERSION) {
        response.writeHead(405, { 'Allow': 'POST', 'Cache-Control': 'no-store' });
        response.end();
        return;
      }
      const sessionId = String(request.headers['mcp-session-id'] || '');
      if (sessionId) sessions.delete(sessionId);
      traceGateway('HTTP DELETE /mcp sid=' + (sessionId ? sessionId.slice(0, 8) : 'none'));
      response.writeHead(200, { 'Cache-Control': 'no-store' });
      response.end();
      return;
    }

    if (request.method !== 'POST') {
      response.writeHead(405, { 'Allow': 'POST, DELETE' });
      response.end();
      return;
    }

    const rawBody = await readRequestBody(request);
    let rpcMessage;
    try { rpcMessage = JSON.parse(rawBody); }
    catch (_) {
      sendJson(response, 400, rpcError(null, -32700, 'Parse error.'));
      return;
    }

    if (!rpcMessage || rpcMessage.jsonrpc !== '2.0' || typeof rpcMessage.method !== 'string') {
      sendJson(response, 400, rpcError(rpcMessage && rpcMessage.id, -32600, 'Invalid JSON-RPC request.'));
      return;
    }

    await handleRpc(request, response, rpcMessage);
  } catch (error) {
    logGatewayFailure('http-request', error);
    const status = error && error.statusCode ? error.statusCode : 500;
    if (!response.headersSent) {
      sendJson(response, status, { error: error instanceof Error ? error.message : String(error) });
    } else {
      response.destroy();
    }
  }
});

server.keepAliveTimeout = 120000;
server.headersTimeout = 125000;

server.on('error', error => {
  process.stderr.write('Hotplug MCP Gateway server error: ' + error.message + '\n');
});

server.listen(options.port, options.listen);
