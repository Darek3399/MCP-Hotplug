'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { McpServerStateCache } = require('../src/McpHotplug/Adapters/mcp-state-cache');
const policy = require('../src/McpHotplug/Adapters/mcp-tool-policy');
const { ToolCatalogManager } = require('../src/McpHotplug/Adapters/hotplug-catalog-manager');
const { HotplugToolDispatcher } = require('../src/McpHotplug/Adapters/hotplug-tool-dispatcher');
const { TOOLS, executeBatch } = require('../src/McpHotplug/Adapters/hotplug-public-tools');
const tasks = require('../src/McpHotplug/Adapters/hotplug-tasks');

function setup() {
  const cache = new McpServerStateCache();
  const group = 'Editor.Level';
  const nativeName = group + '.Current';
  const schema = { type: 'object', additionalProperties: false };
  const proxy = { name: 'invoke', inputSchema: { type: 'object', required: ['command'], properties: {
    group: {type: 'string'}, command: {type: 'string'}, params: {type: 'object', additionalProperties: true}
  } } };
  const inspector = { name: 'inspect', annotations: {readOnlyHint: true}, inputSchema: {
    type: 'object', required: ['names'], properties: {names: {type: 'array', items: {type: 'string'}}}
  } };
  const direct = { name: 'read', inputSchema: schema };
  const tools = [proxy, inspector, direct];
  const dispatcher = policy.detectMetaPattern(tools).dispatcher;
  cache.registerServer({id: 'editor'}, '1');
  cache.setSuccess('editor', { tools });
  cache.setDiscoveredNested('editor', { pattern: 'toolsets', schemaVersion: policy.DISCOVERY_SCHEMA_VERSION,
    meta: {dispatcher, leafInspector: {name: 'inspect', targetParam: 'names', isArray: true}, metaTools: ['invoke','inspect']},
    toolsets: [{name: group, tools: [{name: nativeName}]}, {name: 'Other.Level', tools: [{name: 'Current', inputSchema: schema}]}] });
  const calls = [];
  let active = 0, peak = 0;
  const revision = () => {
    const s = cache.getInternalServer('editor');
    return s.serverRevisionToken + ':' + s.catalogRevision;
  };
  const router = {
    getCachedCatalog: () => cache.buildCatalog({details: true}),
    getServerCache: () => ({state: cache.getServer('editor'), server_revision: revision(), tools}),
    async callServerTool(server, name, rev, args) {
      assert.equal(server, 'editor');
      assert.equal(rev, revision());
      calls.push({name, args});
      if (name === 'inspect') {
        assert.deepEqual(args, {names: [nativeName]});
        return {result: {structuredContent: {tools: {[nativeName]: {name: nativeName, inputSchema: schema}}}}};
      }
      active++;
      peak = Math.max(peak, active);
      await new Promise(resolve => setImmediate(resolve));
      active--;
      return { result: {structuredContent: {name}, content: []} };
    }
  };
  const catalog = new ToolCatalogManager(router);
  const executor = new HotplugToolDispatcher(router, catalog);
  const service = tasks.createService(executor);
  executor.localToolHandler = (id,args) => service.fallback(id,args);
  const run = async (calls, options = {}) => (await executeBatch(executor, service, {calls, ...options}, {}, false)).structuredContent;
  return {catalog, cache, group, nativeName, schema, calls, run, peak: () => peak};
}

test('discovery and execution share IDs and the revision-scoped leaf schema', async () => {
  const {catalog, cache, group, nativeName, schema, calls, run} = setup();
  assert.deepEqual(TOOLS.map(t => t.name), ['all_tools','call_tools']);
  const root = await catalog.getSnapshot();
  assert.equal(root.servers[0].tools_enabled, 3);
  assert(!JSON.stringify(root).includes('Current'));
  const search = await catalog.getSnapshot({search: 'Current'});
  assert.equal(new Set(search.tools.map(t => t.tool_id)).size, 2);
  const branch = await catalog.getSnapshot({path: 'editor/Editor/Level'});
  const id = branch.tools[0].tool_id;
  assert(search.tools.some(t => t.tool_id === id));
  assert.equal(calls.length, 0);
  assert.deepEqual((await catalog.getSnapshot({tool_id: id})).inputSchema, schema);
  assert.equal((await run([{tool_id: id}])).succeeded, 1);
  assert.deepEqual(calls, [{name: 'inspect', args: {names: [nativeName]}},
    {name: 'invoke', args: {group, command: 'Current', params: {}}}]);
  const invalid = await run([{tool_id: id, arguments: {extra: 1}}, {tool_id:'editor::read'}], {stop_on_error: true});
  assert.equal(invalid.results[0].result.code, 'INVALID_ARGUMENTS');
  assert.equal(invalid.skipped, 1);
  cache.setDisabledTools('editor', [policy.joinPath([policy.TOOLSET_ROOT_SEGMENT, group, nativeName])]);
  assert.equal((await run([{tool_id: id}])).results[0].result.code, 'TOOL_DISABLED');
  assert.equal(calls.length, 2);
  assert.equal((await catalog.getSnapshot({tool_id: id})).status, 'disabled');
});

test('batch modes, ordered results and deferred polling', async () => {
  const {run,peak} = setup();
  const items = ['first','second'].map(id => ({id, tool_id:'editor::read'}));
  assert.equal((await run(items)).succeeded, 2);
  assert.equal(peak(), 1);
  assert.deepEqual((await run(items, {mode:'parallel'})).results.map(r => r.id), ['first','second']);
  assert.equal(peak(), 2);
  assert.equal((await run(items, {mode:'invalid'})).code, 'INVALID_ARGUMENTS');
  const {task_id} = await run(items, {execution:'async'});
  assert(task_id);
  let task;
  do {
    await new Promise(resolve => setImmediate(resolve));
    const poll = await run([{tool_id:'@hotplug/task/get', arguments:{task_id}}]);
    task = poll.results[0].result;
  } while (task.status === 'working');
  assert.equal(task.result.structuredContent.succeeded, 2);
});
