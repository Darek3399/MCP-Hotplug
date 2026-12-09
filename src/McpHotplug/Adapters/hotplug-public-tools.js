'use strict';

const discovery = require('./hotplug-discovery');
const tasks = require('./hotplug-tasks');
const { validate } = require('./hotplug-schema-validator');

const instructions =
  'MCP Hotplug connects all enabled local and remote MCP servers behind all_tools and call_tools. ' +
  'Always call all_tools({}) or search to check live servers and tools before saying you lack access. ' +
  'Copy a tool_id from all_tools and execute it with call_tools.';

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
    name: 'call_tools',
    title: 'Execute one or more tools',
    description: 'Execute one or more commands from all_tools. For one command pass one item in calls. ' +
      'Sequential (default) waits for each item to finish before starting the next, e.g. create then edit. ' +
      'Parallel starts independent calls concurrently, e.g. read two unrelated files. Results stay in request order. ' +
      'Arguments are supplied up front. If a later call needs a value returned by an earlier call, send a second request.',
    annotations: {
      title: 'Execute one or more tools',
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
                description: 'Copy tool_id from all_tools. Also accepts all_tools, @hotplug/task/get, @hotplug/task/cancel, and @hotplug/skills/list, /get, /read using the same @hotplug/skills/ prefix.'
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

function sanitizeLabel(value, maxLen = 60) {
  return String(value ?? '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, maxLen);
}

function formatServerEntry(server, includeStatus) {
  const id = sanitizeLabel(server.serverId || server.id, 60);
  const name = sanitizeLabel(server.name || id, 60);
  if (!id && !name) return '';
  const label = !id || !name || name.toLowerCase() === id.toLowerCase()
    ? (name || id)
    : `${name} [${id}]`;
  if (!includeStatus) return label;

  const health = sanitizeLabel(server.health || server.status || 'unknown', 24).toLowerCase();
  const toolsCount = Number.isInteger(server.toolsCount)
    ? server.toolsCount
    : (Number.isInteger(server.tools_count) ? server.tools_count : null);
  let detail = health;
  if (health === 'online') {
    if (server.allToolsDisabled === true) detail = 'online, 0 active tools';
    else if (toolsCount !== null && toolsCount > 0) detail = `online, ${toolsCount} tools`;
  }
  return `${label} (${detail})`;
}

function summarizeServers(servers) {
  if (!Array.isArray(servers) || servers.length === 0) return null;
  const enabled = [];
  const disabled = [];
  for (const server of servers) {
    if (!server || typeof server !== 'object') continue;
    const id = String(server.serverId || server.id || '').trim();
    if (!id) continue;
    const health = String(server.health || server.status || '').toLowerCase();
    if (server.enabled === false || health === 'disabled') {
      disabled.push(server);
    } else {
      enabled.push(server);
    }
  }
  if (enabled.length === 0 && disabled.length === 0) return null;

  const byName = (a, b) =>
    String(a.name || a.serverId || a.id || '').localeCompare(String(b.name || b.serverId || b.id || ''));
  enabled.sort((a, b) => {
    const aOnline = String(a.health || a.status || '').toLowerCase() === 'online' ? 0 : 1;
    const bOnline = String(b.health || b.status || '').toLowerCase() === 'online' ? 0 : 1;
    return aOnline - bOnline || byName(a, b);
  });
  disabled.sort(byName);

  const MAX_ITEMS = 30;
  const formatGroup = (list, includeStatus) => {
    const shown = list.slice(0, MAX_ITEMS).map(item => formatServerEntry(item, includeStatus)).filter(Boolean);
    if (list.length > MAX_ITEMS) shown.push(`+${list.length - MAX_ITEMS} more`);
    return shown.join(', ');
  };

  const enabledText = enabled.length ? formatGroup(enabled, true) : 'none';
  const disabledText = disabled.length ? formatGroup(disabled, false) : 'none';
  return {
    enabledCount: enabled.length,
    disabledCount: disabled.length,
    text: `MCP servers (call all_tools({}) for live status) — Enabled: ${enabledText} | Disabled: ${disabledText}.`
  };
}

function buildPublicTools(servers) {
  const summary = summarizeServers(servers);
  if (!summary) return TOOLS;
  const dynamicDescription =
    'Live gateway to all connected local and remote MCP servers. ' +
    'Always call all_tools({}) or search here before saying you lack access to an app or tool. ' +
    summary.text + ' ' +
    'Open a path or search by name to get ready-to-use tool IDs, e.g. {"search":"GetCurrentLevel"}. ' +
    'Pass {"tool_id":"<returned ID>"} for its complete input schema.';
  return TOOLS.map(tool => tool.name === 'all_tools' ? { ...tool, description: dynamicDescription } : tool);
}

function buildInstructions(servers) {
  const summary = summarizeServers(servers);
  if (!summary) return instructions;
  return instructions + ' ' + summary.text;
}

async function executeBatch(dispatcher, taskService, args, params, modern) {
  const schema = TOOLS.find(tool => tool.name === 'call_tools').inputSchema;
  const errors = validate(schema, args);
  if (errors.length) {
    const error = { code: 'INVALID_ARGUMENTS', message: errors.join('; ') };
    return { isError: true, structuredContent: error, content: [{ type: 'text', text: discovery.encodeToon(error) }] };
  }
  if (args.execution === 'async') return taskService.start(args, schema, params, modern);
  return dispatcher.callBatch({
    calls: args.calls, catalogRevision: args.catalog_revision, mode: args.mode, stopOnError: args.stop_on_error
  });
}

module.exports = { TOOLS, instructions, executeBatch, summarizeServers, buildPublicTools, buildInstructions };
