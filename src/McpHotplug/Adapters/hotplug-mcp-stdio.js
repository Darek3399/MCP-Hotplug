#!/usr/bin/env node
'use strict';

const readline = require('node:readline');
const { HotplugRouterClient } = require('./hotplug-router-client');
const { ToolCatalogManager } = require('./hotplug-catalog-manager');
const { HotplugToolDispatcher } = require('./hotplug-tool-dispatcher');
const toolPolicy = require('./mcp-tool-policy');
const discovery = require('./hotplug-discovery');
const protocol = require('./hotplug-protocol');
const tasks = require('./hotplug-tasks');
const skills = require('./hotplug-skills');
const apps = require('./hotplug-apps');

const SUPPORTED_VERSIONS = new Set(['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']);
const DEFAULT_PROTOCOL_VERSION = '2025-06-18';
const SERVER_INFO = { name: 'MCP Hotplug Gateway', version: '0.9.89' };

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
      writeResult(protocol.discoverResult(SERVER_INFO,
        'Use all_tools with no arguments for the compact catalog; call_tool or call_tools to execute enabled tools.', apps.capabilities(skills.capabilities(tasks.CAPABILITIES,skillRegistry),appRegistry)));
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
      writeMessage({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          protocolVersion,
          capabilities: apps.capabilities({ tools: {}, resources: {} },appRegistry),
          serverInfo: SERVER_INFO,
          instructions:
            'This MCP endpoint exposes three stable tools: all_tools, call_tool, and call_tools. ' +
            'Use all_tools to obtain the current internal tool catalog, call_tool to execute one tool, ' +
            'or call_tools to execute multiple tools in a single batch (strongly preferred whenever 2 or more tool calls are needed).'
        }
      });
      return;
    }

    case 'ping':
      if (modern) { writeError(msg.id,-32601,'Method not found: ping'); return; }
      writeResult({});
      return;

    case 'tools/list':
      writeResult({ tools: apps.decorateTools(TOOLS,appRegistry), ...(modern?{ttlMs:3600000,cacheScope:'private'}:{}) });
      return;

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
            content: [{ type: 'text', text: JSON.stringify(snapshot) }],
            structuredContent: snapshot
          };
        } else if (params.name === 'call_tool') {
          result = taskService.fallback(args.tool_id,args.arguments) || skills.fallback(skillRegistry,args.tool_id,args.arguments) || await dispatcher.call({
            toolId: String(args.tool_id || ''),
            catalogRevision: String(args.catalog_revision || ''),
            arguments: args.arguments
          });
        } else if (params.name === 'call_tools') {
          if (args.execution === 'async') { writeResult(taskService.start(args, TOOLS[2].inputSchema, params, modern)); return; }
          if (args.execution !== undefined && args.execution !== 'sync') { writeResult({isError:true,content:[{type:'text',text:'Invalid execution mode.'}]}); return; }
          result = await dispatcher.callBatch({
            calls: args.calls,
            catalogRevision: String(args.catalog_revision || ''),
            mode: args.mode,
            stopOnError: args.stop_on_error
          });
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