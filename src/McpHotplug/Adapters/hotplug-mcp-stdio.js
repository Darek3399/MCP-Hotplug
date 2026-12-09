#!/usr/bin/env node
'use strict';

const readline = require('node:readline');
const { HotplugRouterClient } = require('./hotplug-router-client');
const { ToolCatalogManager } = require('./hotplug-catalog-manager');
const { HotplugToolDispatcher } = require('./hotplug-tool-dispatcher');
const discovery = require('./hotplug-discovery');
const protocol = require('./hotplug-protocol');
const tasks = require('./hotplug-tasks');
const skills = require('./hotplug-skills');
const apps = require('./hotplug-apps');

const SUPPORTED_VERSIONS = new Set(['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']);
const DEFAULT_PROTOCOL_VERSION = '2025-06-18';
const SERVER_INFO = { name: 'MCP Hotplug Gateway', version: '0.9.89' };

const { executeBatch, buildPublicTools, buildInstructions } = require('./hotplug-public-tools');

function parseArgs(argv) {
  let router = 'http://127.0.0.1:8001/mcp';
  for (let i = 2; i < argv.length; i++) {
    if (argv[i] === '--router' && argv[i + 1]) {
      router = argv[i + 1];
      i++;
    }
  }
  return { router };
}

const options = parseArgs(process.argv);
const routerClient = new HotplugRouterClient(options.router);
const catalogManager = new ToolCatalogManager(routerClient);
const dispatcher = new HotplugToolDispatcher(routerClient, catalogManager);
const taskService = tasks.createService(dispatcher);
const skillRegistry = skills.createDefaultRegistry({onWarning:msg=>process.stderr.write('[MCPHOTPLUG-SKILLS] '+msg+'\n')});
dispatcher.localToolHandler = (toolId,args) => taskService.fallback(toolId,args) || skills.fallback(skillRegistry,toolId,args);
const appRegistry = apps.createDefaultRegistry();

async function fetchServerStatesSafe() {
  try {
    const res = await routerClient.getServerStates(1500);
    return Array.isArray(res && res.servers) ? res.servers : null;
  } catch (_) {
    return null;
  }
}

function writeMessage(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n');
}

function writeError(id, code, message, data) {
  writeMessage({
    jsonrpc: '2.0',
    id: id === undefined ? null : id,
    error: { code, message, ...(data === undefined ? {} : { data }) }
  });
}

async function handleMessage(msg) {
  if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
    if (msg && msg.id !== undefined) writeError(msg.id, -32600, 'Invalid Request');
    return;
  }

  if (msg.id === undefined || msg.id === null) return;

  const meta = protocol.readMeta(msg);
  const modern = msg.method === 'server/discover' || meta.version === protocol.MODERN_VERSION;
  if ((meta.version && !protocol.SUPPORTED_VERSIONS.includes(meta.version)) ||
      (modern && meta.version !== protocol.MODERN_VERSION)) {
    writeError(msg.id, -32022, 'Unsupported protocol version.', { supported: protocol.SUPPORTED_VERSIONS, requested: meta.version || null });
    return;
  }
  if (modern && !meta.hasCapabilities) {
    writeError(msg.id, -32602, 'Modern requests require clientCapabilities metadata.');
    return;
  }
  const writeResult = result => writeMessage({jsonrpc:'2.0',id:msg.id,result:modern?protocol.modernResult(result,SERVER_INFO):result});

  switch (msg.method) {
    case 'server/discover': {
      const liveServers = await fetchServerStatesSafe();
      const discovered = protocol.discoverResult(
        SERVER_INFO,
        buildInstructions(liveServers),
        apps.capabilities(skills.capabilities(tasks.CAPABILITIES,skillRegistry),appRegistry)
      );
      discovered.ttlMs = 60000;
      writeResult(discovered);
      return;
    }
    case 'initialize': {
      if (modern) { writeError(msg.id,-32601,'Method not found: initialize'); return; }
      const requested = String((msg.params && msg.params.protocolVersion) || '').trim();
      if (requested === protocol.MODERN_VERSION) {
        writeError(msg.id,-32022,'Use modern per-request metadata and server/discover.',{supported:protocol.SUPPORTED_VERSIONS,requested});
        return;
      }
      const protocolVersion = SUPPORTED_VERSIONS.has(requested) ? requested : DEFAULT_PROTOCOL_VERSION;
      const liveServers = await fetchServerStatesSafe();
      writeMessage({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          protocolVersion,
          capabilities: apps.capabilities({ tools: {}, resources: {} },appRegistry),
          serverInfo: SERVER_INFO,
          instructions: buildInstructions(liveServers)
        }
      });
      return;
    }

    case 'ping':
      if (modern) { writeError(msg.id,-32601,'Method not found: ping'); return; }
      writeResult({});
      return;

    case 'tools/list': {
      const liveServers = await fetchServerStatesSafe();
      writeResult({
        tools: apps.decorateTools(buildPublicTools(liveServers), appRegistry),
        ...(modern ? { ttlMs: 60000, cacheScope: 'private' } : {})
      });
      return;
    }

    case 'skills/list':
    case 'skills/get':
    case 'resources/list':
    case 'resources/read':
    case 'resources/templates/list':
    case 'resources/directory/read':
      try {
        if (!modern && (msg.method.startsWith('skills/') || msg.method==='resources/directory/read'))
          throw Object.assign(new Error('Method not found: '+msg.method),{code:-32601});
        const result=apps.handle(appRegistry,skillRegistry,msg.method,msg.params||{});
        if (!modern) {delete result.ttlMs;delete result.cacheScope;}
        writeResult(result);
      } catch (error) {writeError(msg.id,Number.isInteger(error.code)?error.code:-32603,error.message);}
      return;

    case 'tasks/get':
    case 'tasks/update':
    case 'tasks/cancel':
      try { writeResult(taskService.native(msg.method, msg.params, modern)); }
      catch (error) { writeError(msg.id, Number.isInteger(error.code) ? error.code : -32603, error.message, error.data); }
      return;

    case 'tools/call': {
      const params = msg.params && typeof msg.params === 'object' ? msg.params : {};
      const args = params.arguments && typeof params.arguments === 'object' ? params.arguments : {};
      try {
        let result;
        if (params.name === 'all_tools') {
          const snapshot = await catalogManager.getSnapshot(args);
          result = {
            content: [{ type: 'text', text: discovery.encodeToon(snapshot) }],
            structuredContent: snapshot
          };
        } else if (params.name === 'call_tools') {
          result = await executeBatch(dispatcher, taskService, args, params, modern);
        } else {
          result = {
            isError: true,
            content: [{ type: 'text', text: 'Unknown Hotplug tool: ' + String(params.name || '') }]
          };
        }
        writeResult(result);
      } catch (error) {
        writeResult({
          isError: true,
          content: [{
            type: 'text',
            text: 'Hotplug tool execution failed: ' + (error instanceof Error ? error.message : String(error))
          }]
        });
      }
      return;
    }

    default:
      writeError(msg.id, -32601, 'Method not found: ' + msg.method);
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', line => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch (_) {
    writeError(null, -32700, 'Parse error');
    return;
  }
  Promise.resolve(handleMessage(parsed)).catch(err => {
    process.stderr.write('[MCPHOTPLUG-STDIO-FAILURE] ' + (err instanceof Error ? err.message : String(err)) + '\n');
  });
});
