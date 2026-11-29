'use strict';

// Stable zero-argument catalog descriptor shared by HTTP and STDIO.
// No ranking, tags, paging or search index. Catalog projection lives in
// mcp-tool-policy; execution permissions remain in the router.
const INPUT_SCHEMA = {type:'object',properties:{},additionalProperties:false};
const DESCRIPTION = 'Return the cached MCP catalog: full schemas for enabled executable tools; enabled and mixed category names; fully disabled category names without descendants; disabled tool names only in active/mixed branches. Disabled servers have no tool lists. For an exact category inventory use Hotplug Control list_tools explicitly; nested tools use their native inspector/dispatcher. The cache may wait for in-progress discovery, but does not itself probe upstream. No arguments.';
module.exports={INPUT_SCHEMA,DESCRIPTION};
