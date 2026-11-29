#!/usr/bin/env node
'use strict';
[process.stdin, process.stdout, process.stderr].forEach(s => { if (s && typeof s.on === 'function') s.on('error', () => {}); });

const http = require('node:http');
const crypto = require('node:crypto');
const { URL } = require('node:url');
const { HotplugRouterClient } = require('./hotplug-router-client');
const { ToolCatalogManager } = require('./hotplug-catalog-manager');
const { HotplugToolDispatcher } = require('./hotplug-tool-dispatcher');
const toolPolicy = require('./mcp-tool-policy');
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

function sendJson(response, statusCode, payload, headers = {}) {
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
  const detail = String(error instanceof Error ? error.message : error)
    .replace(/(Bearer\s+)[^\s,;]+/gi, '$1[REDACTED]')
    .replace(/github_pat_[A-Za-z0-9_]+/gi, '[REDACTED]')
    .replace(/\bgh[pousr]_[A-Za-z0-9_]+\b/gi, '[REDACTED]')
    .replace(/((?:authorization|token|secret|api[_-]?key)\s*[:=]\s*)[^\s,;]+/gi, '$1[REDACTED]')
    .replace(/([?&](?:access_token|token|api[_-]?key|secret|authorization)=)[^&\s]+/gi, '$1[REDACTED]')
    .replace(/[\r\n\t]+/g, ' ')
    .slice(0, 320);
  process.stderr.write('[MCPHOTPLUG-GATEWAY-FAILURE] method=' + String(method) + ' ' + detail + '\n');
}

function textResult(value) {
  const serialized = JSON.stringify(value);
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

const TOOLS = [
  {
    name: 'all_tools',
    title: 'Get the live Hotplug tool catalog',
    description: discovery.DESCRIPTION,
    annotations: {
      title: 'Get the live Hotplug tool catalog',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    },
    inputSchema: discovery.INPUT_SCHEMA
  },
  {
    name: 'call_tool',
    title: 'Call a tool through MCP Hotplug',
    description:
      'Executes one tool using the current cached descriptor and routes directly to that tool’s upstream worker. ' +
      'It does not refresh or probe the global catalog and does not wait for checks of other servers. ' +
      'Arguments are validated against the selected server’s latest cached inputSchema. ' +
      'When 2 or more tool calls are needed, prefer call_tools to execute them in a single batch.',
    annotations: {
      title: 'Call a tool through MCP Hotplug',
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true
    },
    inputSchema: {
      type: 'object',
      properties: {
        tool_id: {
          type: 'string',
          description: 'Exact tool_id from all_tools; @hotplug/task/get or /cancel for returned task_id; @hotplug/skills/list, @hotplug/skills/get, @hotplug/skills/read for workflow resources.'
        },
        catalog_revision: {
          type: 'string',
          description: 'Optional global catalog revision returned by all_tools; informational only.'
        },
        arguments: {
          type: 'object',
          description: 'Arguments matching the selected tool inputSchema.',
          additionalProperties: true
        }
      },
      required: ['tool_id', 'arguments'],
      additionalProperties: false
    }
  },
  {
    name: 'call_tools',
    title: 'Call multiple tools in one batch',
    description:
      'Executes multiple tools (up to 50) in a single MCP request and returns all results in input order. ' +
      'Strongly preferred whenever 2 or more tool calls are needed (reads, searches, edits, Unreal queries, or mixed servers). ' +
      'Runs sequentially by default to preserve order, or in parallel (mode="parallel") for independent queries. ' +
      'Also supports tool_id="all_tools" inside the batch. Set execution="async" only when deferred results are appropriate; poll using the returned task handle.',
    annotations: {
      title: 'Call multiple tools in one batch',
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true
    },
    inputSchema: {
      type: 'object',
      properties: {
        calls: {
          type: 'array',
          minItems: 1,
          maxItems: 50,
          description: 'Ordered list of tool calls to execute.',
          items: {
            type: 'object',
            properties: {
              id: {
                type: 'string',
                description: 'Optional caller-defined identifier echoed back in the corresponding result.'
              },
              tool_id: {
                type: 'string',
                description: 'Exact tool_id returned by all_tools (or "all_tools").'
              },
              arguments: {
                type: 'object',
                description: 'Arguments matching the selected tool inputSchema (defaults to {}).',
                additionalProperties: true
              },
              catalog_revision: {
                type: 'string',
                description: 'Optional per-call catalog revision override.'
              }
            },
            required: ['tool_id'],
            additionalProperties: false
          }
        },
        mode: {
          type: 'string',
          enum: ['sequential', 'parallel'],
          description: 'Execution mode: "sequential" (default, preserves order) or "parallel" (concurrent independent calls).'
        },
        execution: tasks.MODE_SCHEMA,
        stop_on_error: {
          type: 'boolean',
          description: 'When mode is "sequential", skip remaining calls after the first failure (default: false).'
        },
        catalog_revision: {
          type: 'string',
          description: 'Optional global catalog revision returned by all_tools.'
        }
      },
      required: ['calls'],
      additionalProperties: false
    }
  }
];

const options = parseArgs(process.argv);
const routerClient = new HotplugRouterClient(options.router);
const catalogManager = new ToolCatalogManager(routerClient);
const dispatcher = new HotplugToolDispatcher(routerClient, catalogManager);
const taskService = tasks.createService(dispatcher);
const skillRegistry = skills.createDefaultRegistry({onWarning:msg=>process.stderr.write('[MCPHOTPLUG-SKILLS] '+msg+'\n')});
dispatcher.localToolHandler = (toolId,args) => taskService.fallback(toolId,args) || skills.fallback(skillRegistry,toolId,args);
const appRegistry = apps.createDefaultRegistry();
const sessions = new Map();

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

async function handleToolCall(params, modern = false) {
  const args = params && params.arguments && typeof params.arguments === 'object'
    ? params.arguments
    : {};

  if (params.name === 'all_tools') {
    const snapshot = await catalogManager.getSnapshot(args);
    return textResult(snapshot);
  }

  if (params.name === 'call_tool') {
    const local = taskService.fallback(args.tool_id, args.arguments) || skills.fallback(skillRegistry,args.tool_id,args.arguments);
    if (local) return local;
    const result = await dispatcher.call({
      toolId: String(args.tool_id || ''),
      catalogRevision: String(args.catalog_revision || ''),
      arguments: args.arguments
    });
    return result;
  }

  if (params.name === 'call_tools') {
    if (args.execution === 'async') return taskService.start(args, TOOLS[2].inputSchema, params, modern);
    if (args.execution !== undefined && args.execution !== 'sync')
      return {isError:true,content:[{type:'text',text:'Invalid execution mode.'}]};
    const result = await dispatcher.callBatch({
      calls: args.calls,
      catalogRevision: String(args.catalog_revision || ''),
      mode: args.mode,
      stopOnError: args.stop_on_error
    });
    return result;
  }

  return {
    isError: true,
    content: [{ type: 'text', text: 'Unknown Hotplug tool: ' + String(params.name || '') }]
  };
}

async function handleRpc(request, response, rpcMessage) {
  const sessionId = String(request.headers['mcp-session-id'] || '');
  const session = sessionId ? touchSession(sessionId) : null;
  const requestVersion = getModernProtocolVersion(request, rpcMessage);

  if (requestVersion.error) {
    sendJson(response, 400, rpcError(rpcMessage.id, -32020, requestVersion.error));
    return;
  }

  const requestedVersion = requestVersion.version;
  const isDiscover = rpcMessage.method === 'server/discover';
  const isModern = isDiscover || requestedVersion === MODERN_PROTOCOL_VERSION;

  if (requestedVersion && requestedVersion !== MODERN_PROTOCOL_VERSION &&
      !LEGACY_PROTOCOL_VERSIONS.has(requestedVersion)) {
    sendUnsupportedModernVersion(response, rpcMessage.id, requestedVersion);
    return;
  }

  if (isModern && requestedVersion !== MODERN_PROTOCOL_VERSION) {
    sendUnsupportedModernVersion(response, rpcMessage.id, requestedVersion);
    return;
  }

  if (isModern) {
    if (!requestVersion.headerVersion || !requestVersion.metaVersion ||
        !requestVersion.hasClientCapabilities) {
      sendJson(response, 400, rpcError(
        rpcMessage.id,
        -32020,
        'Modern requests must include MCP-Protocol-Version and params._meta protocolVersion and clientCapabilities.'
      ));
      return;
    }

    const methodHeader = String(request.headers['mcp-method'] || '').trim();
    if (!methodHeader || methodHeader !== rpcMessage.method) {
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
  }

  if (!isModern && effectiveSession && requestedVersion &&
      LEGACY_PROTOCOL_VERSIONS.has(requestedVersion) &&
      requestedVersion !== effectiveSession.protocolVersion) {
    effectiveSession.protocolVersion = requestedVersion;
  }

  if (!isModern && rpcMessage.id === undefined && rpcMessage.method === 'notifications/initialized') {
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

      result = {
        resultType: 'complete',
        supportedVersions: [...LEGACY_PROTOCOL_VERSIONS, MODERN_PROTOCOL_VERSION],
        capabilities: apps.capabilities(skills.capabilities(tasks.CAPABILITIES,skillRegistry),appRegistry),
        _meta: { 'io.modelcontextprotocol/serverInfo': SERVER_INFO },
        instructions:
          'This MCP endpoint exposes three stable tools: all_tools, call_tool, and call_tools. ' +
          'Use all_tools to obtain the current internal tool catalog, call_tool to execute one tool, ' +
          'or call_tools to execute multiple tools in a single batch (strongly preferred whenever 2 or more tool calls are needed).',
        ttlMs: 3600000,
        cacheScope: 'private'
      };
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

      result = {
        protocolVersion: selectedVersion,
        capabilities: apps.capabilities({ tools: {}, resources: {} },appRegistry),
        serverInfo: SERVER_INFO,
        instructions:
          'This MCP endpoint exposes three stable tools: all_tools, call_tool, and call_tools. ' +
          'Use all_tools to discover the current internal catalog, call_tool for one tool, ' +
          'or call_tools to execute multiple tools in a single batch (strongly preferred whenever 2 or more tool calls are needed).'
      };
      break;
    }

    case 'tools/list':
      result = { tools: apps.decorateTools(TOOLS,appRegistry) };
      if (isModern) {
        result.ttlMs = 3600000;
        result.cacheScope = 'private';
      }
      break;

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
      } catch (error) {
        sendJson(response, isModern ? (error.code === -32601 ? 404 : 400) : 200,
          rpcError(rpcMessage.id, Number.isInteger(error.code) ? error.code : -32603, error.message, error.data),
          isModern ? {'MCP-Protocol-Version': MODERN_PROTOCOL_VERSION} : {});
        return;
      }
      break;

    case 'tools/call':
      try {
        result = await handleToolCall(rpcMessage.params || {}, isModern);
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
    result.ttlMs = 3600000;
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
