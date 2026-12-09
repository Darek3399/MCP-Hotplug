'use strict';

const crypto = require('node:crypto');
const toolPolicy = require('./mcp-tool-policy');
const discovery = require('./hotplug-discovery');
const { validate } = require('./hotplug-schema-validator');

const SOURCE_META_KEY = 'com.mcphotplug/source';

function safeObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function encodeToolId(serverId, toolName) {
  return encodeURIComponent(serverId) + '::' + encodeURIComponent(toolName);
}

function collectTopLevelDisabledNames(disabledItems, outSet) {
  if (!Array.isArray(disabledItems)) return;
  for (const item of disabledItems) {
    if (typeof item === 'string' && item.trim()) {
      outSet.add(item.trim());
    } else if (item && typeof item === 'object' && !Array.isArray(item)) {
      for (const key of Object.keys(item)) {
        if (key && key.trim()) outSet.add(key.trim());
      }
    }
  }
}

function catalogSelection(args) {
  return {
    paths: [...new Set([args.path, ...(args.paths ?? [])].map(path => String(path ?? '').trim())
      .filter(Boolean).map(path => toolPolicy.joinPath(toolPolicy.splitPath(path))))],
    search: (args.search ?? '').trim().toLowerCase()
  };
}

function getBranch(hierarchy, segments) {
  let children = hierarchy;
  let branch;
  const category = [];
  for (const segment of segments) {
    // Accept the native qualified spelling as an alias for the visible path.
    const parts = children && Object.hasOwn(children, segment) ? [segment] : segment.split('.');
    for (const part of parts) {
      if (!children || !Object.hasOwn(children, part)) return undefined;
      category.push(part);
      branch = children[part];
      children = branch.children;
    }
  }
  return { category, status: branch.status };
}

function categoryOverview(hierarchy) {
  return Object.fromEntries(Object.entries(hierarchy).map(([name, branch]) => [
    name,
    branch.status !== 'disabled' && Object.keys(branch.children).length
      ? categoryOverview(branch.children)
      : branch.status
  ]));
}

function buildDiscoveryView(snapshot, args) {
  const { paths, search } = catalogSelection(args);
  const base = { catalog_revision: snapshot.catalog_revision, status: snapshot.status };
  if (snapshot.refresh_error) base.refresh_error = snapshot.refresh_error;
  if (!paths.length && !search) {
    const counts = new Map();
    for (const tool of snapshot.tools) counts.set(tool.source.server_id, (counts.get(tool.source.server_id) || 0) + 1);
    return {
      ...base,
      servers: snapshot.servers.map(server => ({
        id: server.id, name: server.name, status: server.status,
        ...(server.description ? { description: server.description } : {}),
        tools_enabled: counts.get(server.id) || 0,
        tools_disabled: server.catalog_tool_total == null ? null : server.catalog_tool_total - (counts.get(server.id) || 0),
        ...(server.last_error ? { last_error: server.last_error } : {})
      })),
      hierarchy: Object.fromEntries(snapshot.servers.filter(server => server.enabled && server.hierarchy &&
        Object.keys(server.hierarchy).length).map(server => [server.id, categoryOverview(server.hierarchy)]))
    };
  }
  const scopes = [];
  const branches = paths.map(path => {
    const [id, ...segments] = toolPolicy.splitPath(path);
    const server = snapshot.servers.find(item => item.id === id);
    if (!server) return { path, status: 'unknown' };
    if (!server.enabled) return { path, status: 'disabled' };
    const branch = segments.length ? getBranch(server.hierarchy, segments) :
      { category: [], status: server.status };
    if (!branch) return { path, status: 'unknown' };
    if (branch.status === 'disabled') return { path, status: 'disabled' };
    scopes.push(toolPolicy.joinPath([id, ...branch.category]));
    let children = server.hierarchy || {};
    for (const segment of branch.category) children = children[segment].children;
    return { path, status: branch.status, ...(Object.keys(children).length ? {
      categories: Object.fromEntries(Object.entries(children).map(([name, child]) => [name, child.status]))
    } : {}) };
  });
  const tools = snapshot.tools.filter(tool => {
    const scope = tool.category || toolPolicy.joinPath([tool.source.server_id]);
    if (paths.length && !scopes.some(path => path === scope || (search && scope.startsWith(path + '/')))) return false;
    return !search || tool.name.toLowerCase().includes(search) || tool.description.toLowerCase().includes(search);
  }).map(tool => ({ tool_id: tool.tool_id, name: tool.name, description: tool.description,
    ...(args.format === 'full' && tool.inputSchema ? {inputSchema: tool.inputSchema} : {}) }));
  return { ...base, ...(paths.length ? { branches } : {}), tools };
}

class ToolCatalogManager {
  constructor(routerClient) {
    this.routerClient = routerClient;
    this.revision = 0;
    this.fingerprint = '';
    this.toolIndex = new Map();
    this.disabledToolIndex = new Map();
    this.allDisabledServers = new Map();
    this.disabledNestedPaths = new Map();
    this.canSelfManage = false;
    this.lastSnapshot = null;
    this.inspected = new Map();
  }

  async getCatalog(cacheOnly = false) {
    try {
      const result = await this.routerClient.getCachedCatalog(cacheOnly, true);
      if (!Array.isArray(result.tools) || !Array.isArray(result.servers))
        throw new Error('Internal router cache API returned an invalid catalog.');

      const disabledToolIndex = new Map();
      const inventory = new Map();
      const allDisabledServers = new Map();

      const statusSource = result.servers.map(item => {
        const id = String(item.serverId || item.id || '');
        const name = String(item.name || id);
        const disabledTools = Array.isArray(item.disabledTools) ? item.disabledTools : [];
        const allToolsDisabled = item.allToolsDisabled === true;

        if (id && allToolsDisabled) {
          allDisabledServers.set(id, { serverId: id, serverName: name });
        }
        if (id && disabledTools.length > 0) {
          const topNames = new Set();
          collectTopLevelDisabledNames(disabledTools, topNames);
          for (const tName of topNames) {
            disabledToolIndex.set(encodeToolId(id, tName), {
              serverId: id,
              serverName: name,
              originalName: tName
            });
          }
        }

        const entry = {
          id,
          name,
          enabled: item.enabled !== false,
          pending: item.pending === true,
          scope: String(item.scope || 'local'),
          transport: String(item.transport || 'http'),
          status: String(item.health || item.status || 'Unknown'),
          is_polling: Boolean(item.isPolling),
          is_discovering: Boolean(item.isDiscovering),
          tools_load_state: String(item.toolsLoadState || 'not_loaded'),
          poll_interval_ms: Number(item.pollIntervalMs) || 0,
          tools_count: Number.isInteger(item.toolsCount)
            ? item.toolsCount
            : (Number.isInteger(item.tools_count) ? item.tools_count : 0),
          stale: Boolean(item.stale),
          last_attempt_at: item.lastAttemptAt || null,
          last_completed_at: item.lastCompletedAt || null,
          last_success_at: item.lastSuccessAt || null,
          response_time_ms: Number.isFinite(item.responseTimeMs) ? item.responseTimeMs : null,
          consecutive_failures: Number(item.consecutiveFailures) || 0,
          last_error: item.lastError || item.last_error || null
        };
        if (Number.isInteger(item.totalToolsCount)) entry.total_tools_count = item.totalToolsCount;
        if (Number.isInteger(item.catalogToolTotal)) entry.catalog_tool_total = item.catalogToolTotal;
        if (allToolsDisabled) entry.all_tools_disabled = true;
        if (typeof item.description === 'string') entry.description = item.description;
        if (item.catalogHierarchy) entry.hierarchy = item.catalogHierarchy;
        if (item.catalogBranch && entry.enabled) inventory.set(id, item.catalogBranch);
        // Full internal hierarchy above is retained for the disabled lookup.
        // Only model-facing metadata is compacted.
        if (entry.enabled) {
          const projection = item.catalogCategories;
          if (projection) {
            if (projection.enabledCategories.length) entry.enabled_categories = projection.enabledCategories;
            if (projection.disabledCategories.length) entry.disabled_categories = projection.disabledCategories;
            if (projection.disabledTools.length) entry.disabled_tools = projection.disabledTools;
          } else if (disabledTools.length > 0) entry.disabled_tools = disabledTools;
        }
        return entry;
      }).filter(item => item.id);

      const configuredServers = new Map(statusSource.map(item => [item.id, item]));
      const servers = new Map();
      for (const item of statusSource) servers.set(item.id, { ...item });

      const toolIndex = new Map();
      const tools = [];
      for (const rawTool of result.tools) {
        if (!rawTool || typeof rawTool.name !== 'string' || !rawTool.name.trim()) continue;
        const source = safeObject(safeObject(rawTool._meta)[SOURCE_META_KEY]);
        const serverId = String(source.serverId || 'unknown');
        const serverName = String(source.serverName || serverId);
        const originalName = String(source.originalName || rawTool.name);
        if (inventory.get(serverId)?.internalTools?.includes(originalName)) continue;
        const toolId = encodeToolId(serverId, originalName);

        const descriptor = {
          tool_id: toolId,
          name: originalName,
          description: String(rawTool.description || ''),
          inputSchema: safeObject(rawTool.inputSchema),
          source: { server_id: serverId, server_name: serverName }
        };
        if (rawTool.title) descriptor.title = String(rawTool.title);
        if (rawTool.outputSchema) descriptor.outputSchema = rawTool.outputSchema;
        if (rawTool.annotations) descriptor.annotations = rawTool.annotations;

        tools.push(descriptor);
        toolIndex.set(toolId, {
          toolId,
          serverId,
          serverName,
          originalName,
          inputSchema: descriptor.inputSchema
        });

        if (!servers.has(serverId)) {
          const configured = configuredServers.get(serverId);
          servers.set(serverId, {
            id: serverId,
            name: String((configured && configured.name) || serverName),
            enabled: configured ? configured.enabled : true,
            pending: Boolean(configured && configured.pending),
            scope: String((configured && configured.scope) || 'local'),
            transport: String((configured && configured.transport) || 'http'),
            status: String((configured && configured.status) || 'Unknown'),
            is_polling: Boolean(configured && configured.is_polling),
            poll_interval_ms: configured ? configured.poll_interval_ms : 0,
            tools_count: configured ? configured.tools_count : 0,
            stale: Boolean(configured && configured.stale),
            last_attempt_at: configured ? configured.last_attempt_at : null,
            last_completed_at: configured ? configured.last_completed_at : null,
            last_success_at: configured ? configured.last_success_at : null,
            response_time_ms: configured ? configured.response_time_ms : null,
            consecutive_failures: configured ? configured.consecutive_failures : 0,
            last_error: configured ? configured.last_error : null
          });
        }
      }

      for (const [serverId, branch] of inventory) {
        const server = servers.get(serverId);
        if (!branch.dispatcher) continue;
        const hidden = new Set(branch.internalTools || []);
        if (server.catalog_tool_total != null) server.catalog_tool_total -= hidden.size;
        for (const leaf of branch.nested) {
          const toolId = discovery.nestedToolId(serverId, leaf);
          const group = leaf.native_toolset || '';
          const name = group && leaf.name.startsWith(group + '.') ? leaf.name.slice(group.length + 1) : leaf.name;
          const schema = leaf.inputSchema && Object.keys(leaf.inputSchema).length ? leaf.inputSchema : null;
          const tool = {
            tool_id: toolId, name, description: leaf.description || '',
            category: [toolPolicy.joinPath([serverId]), leaf.category].filter(Boolean).join('/'),
            source: { server_id: serverId, server_name: server.name }, inputSchema: schema
          };
          tools.push(tool);
          toolIndex.set(toolId, {
            toolId, originalName: branch.dispatcher.name, serverId, serverName: server.name,
            inputSchema: schema, revision: branch.serverRevision,
            route: { dispatcher: branch.dispatcher, inspector: branch.inspector, group, name, nativeName: leaf.name }
          });
        }
      }

      tools.sort((a, b) =>
        a.source.server_id.localeCompare(b.source.server_id) || a.name.localeCompare(b.name));
      const serverList = [...servers.values()].sort((a, b) => a.id.localeCompare(b.id));
      const nextFingerprint = crypto.createHash('sha256')
        .update(JSON.stringify({ servers: serverList, tools }))
        .digest('hex');

      if (nextFingerprint !== this.fingerprint) {
        this.revision += 1;
        this.fingerprint = nextFingerprint;
      }

      const canSelfManage = result.can_self_manage === true;
      const snapshot = {
        catalog_revision: String(result.catalog_revision || this.revision),
        cache_revision: String(result.cache_revision || ''),
        status: 'ready',
        generated_at: new Date().toISOString(),
        disabled_tools_note: String(result.disabled_tools_note || toolPolicy.getDisabledToolsNote(canSelfManage)),
        servers: serverList,
        tools
      };
      for (const [id, entry] of this.inspected) {
        if (toolIndex.get(id)?.revision !== entry.revision) this.inspected.delete(id);
      }
      this.toolIndex = toolIndex;
      this.disabledToolIndex = disabledToolIndex;
      this.allDisabledServers = allDisabledServers;
      this.disabledNestedPaths = new Map([...inventory].filter(([, branch]) => branch.disabledPaths?.length)
        .map(([id, branch]) => [id, toolPolicy.createDisabledSet(branch.disabledPaths)]));
      this.canSelfManage = canSelfManage;
      this.lastSnapshot = snapshot;
      return { snapshot, toolIndex };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const fallbackNote = toolPolicy.getDisabledToolsNote(this.canSelfManage);
      const snapshot = this.lastSnapshot
        ? JSON.parse(JSON.stringify(this.lastSnapshot))
        : {
          catalog_revision: String(this.revision),
          cache_revision: '',
          status: 'stale',
          generated_at: new Date().toISOString(),
          disabled_tools_note: fallbackNote,
          servers: [],
          tools: []
        };
      snapshot.status = 'stale';
      snapshot.generated_at = new Date().toISOString();
      snapshot.disabled_tools_note = fallbackNote;
      snapshot.refresh_error = message;
      return { snapshot, toolIndex: this.toolIndex };
    }
  }

  getCachedDescriptor(toolId) {
    return this.toolIndex.get(String(toolId)) || null;
  }

  getDisabledDescriptor(toolId) {
    const key = String(toolId || '');
    if (this.disabledToolIndex.has(key)) return this.disabledToolIndex.get(key);
    const sep = key.indexOf('::');
    if (sep > 0) {
      let serverId = key.slice(0, sep);
      let originalName = key.slice(sep + 2);
      try { serverId = decodeURIComponent(serverId); } catch (_) {}
      const disabled = this.disabledNestedPaths.get(serverId);
      if (disabled && originalName.startsWith('/')) {
        try {
          const segments = originalName.slice(1).split('/').map(decodeURIComponent);
          if (toolPolicy.isPathDisabled(toolPolicy.joinPath([toolPolicy.TOOLSET_ROOT_SEGMENT, ...segments]), disabled))
            return { serverId, serverName: serverId, originalName: segments.at(-1) };
        } catch (_) { /* Malformed IDs fall through to the normal missing-tool result. */ }
      }
      try { originalName = decodeURIComponent(originalName); } catch (_) {}
      if (this.allDisabledServers.has(serverId)) {
        const srv = this.allDisabledServers.get(serverId);
        return { serverId: srv.serverId, serverName: srv.serverName, originalName };
      }
    }
    return null;
  }

  async getCurrentServerToolDescriptor(descriptor) {
    const current = await this.routerClient.getServerCache(descriptor.serverId);
    const state = current && current.state;
    if (!state || state.enabled === false || !Array.isArray(current.tools)) return null;
    if (current.allToolsDisabled === true) return { ...descriptor, disabled: true };

    if (descriptor.route && current.server_revision !== descriptor.revision) {
      // Refresh only before dispatch. The router independently checks this revision again.
      const { toolIndex, snapshot } = await this.getCatalog(true);
      if (snapshot.status !== 'ready') throw new Error('Current catalog unavailable.');
      const fresh = toolIndex.get(descriptor.toolId);
      if (!fresh) return this.getDisabledDescriptor(descriptor.toolId) ? { ...descriptor, disabled: true } : null;
      if (fresh.revision !== current.server_revision) {
        throw Object.assign(new Error('The server catalog changed during lookup.'), {code: 'CATALOG_CHANGED'});
      }
      descriptor = fresh;
    }
    const tool = current.tools.find(item =>
      item && typeof item.name === 'string' && item.name === descriptor.originalName
    );
    if (!tool) {
      const disabledTop = Array.isArray(current.disabledTopLevelTools) ? current.disabledTopLevelTools : [];
      if (disabledTop.includes(descriptor.originalName)) return { ...descriptor, disabled: true };
      return null;
    }

    return {
      ...descriptor,
      disabled: false,
      serverRevision: String(current.server_revision || ''),
      inputSchema: descriptor.route ? descriptor.inputSchema : safeObject(tool.inputSchema),
      description: String(tool.description || ''),
      state
    };
  }

  async schemaFor(descriptor) {
    if (descriptor.inputSchema || !descriptor.route?.inspector) return descriptor.inputSchema;
    const existing = this.inspected.get(descriptor.toolId);
    if (existing?.revision === descriptor.revision) return existing.promise;
    const { inspector, name, nativeName } = descriptor.route;
    const qualified = nativeName;
    const request = { [inspector.targetParam]: inspector.isArray ? [qualified] : qualified };
    const promise = this.routerClient.callServerTool(descriptor.serverId, inspector.name, descriptor.revision, request)
      .then(({result}) => {
        const schema = toolPolicy.inspectedSchema(result, [qualified, nativeName, name]);
        if (!schema) throw new Error('No matching input schema returned for ' + descriptor.toolId);
        return schema;
      });
    this.inspected.set(descriptor.toolId, { revision: descriptor.revision, promise });
    try { return await promise; }
    catch (error) {
      if (this.inspected.get(descriptor.toolId)?.promise === promise) this.inspected.delete(descriptor.toolId);
      throw error;
    }
  }

  async getSnapshot(args = {}) {
    const errors = validate(discovery.INPUT_SCHEMA, args);
    if (errors.length) throw new Error('Invalid discovery arguments: ' + errors.join('; '));
    const { snapshot, toolIndex } = await this.getCatalog(true);
    if (!args.tool_id) {
      const view = buildDiscoveryView(snapshot, args);
      if (args.format === 'full' && view.tools) {
        for (const tool of view.tools) {
          if (tool.inputSchema) continue;
          try {
            const schema = await this.schemaFor(toolIndex.get(tool.tool_id));
            if (schema) tool.inputSchema = schema;
            else tool.schema_status = 'unavailable';
          } catch (error) {
            tool.schema_status = 'unavailable';
            tool.schema_error = error.message;
          }
        }
      }
      return view;
    }
    const tool = snapshot.tools.find(entry => entry.tool_id === args.tool_id);
    if (!tool) return { status: this.getDisabledDescriptor(args.tool_id) ? 'disabled' : 'unknown', tool_id: args.tool_id };
    const schema = await this.schemaFor(toolIndex.get(args.tool_id));
    return { ...tool, ...(schema ? { inputSchema: schema } : { schema_status: 'unavailable' }) };
  }

}

module.exports = { ToolCatalogManager };
