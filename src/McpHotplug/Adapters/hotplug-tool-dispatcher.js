'use strict';

const { validate: validateSchema } = require('./hotplug-schema-validator');
const toolPolicy = require('./mcp-tool-policy');

const MAX_BATCH_CALLS = 50;
const MAX_PARALLEL_CONCURRENCY = 6;

function toolError(code, message, details = {}) {
  const payload = { code, message, ...details };
  return {
    isError: true,
    content: [{ type: 'text', text: JSON.stringify(payload) }],
    structuredContent: payload
  };
}

function extractBatchItemPayload(mcpResult, index, extraContentBlocks) {
  if (!mcpResult || typeof mcpResult !== 'object') {
    return { isError: true, result: { code: 'INVALID_RESULT', message: 'Tool returned an invalid result.' } };
  }
  const isError = mcpResult.isError === true;
  const content = Array.isArray(mcpResult.content) ? mcpResult.content : [];
  const textParts = [];
  let attachmentsCount = 0;

  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'text' && typeof block.text === 'string') {
      textParts.push(block.text);
    } else {
      attachmentsCount += 1;
      extraContentBlocks.push(block);
    }
  }

  let data;
  if (mcpResult.structuredContent !== undefined) {
    data = mcpResult.structuredContent;
  } else if (textParts.length === 1) {
    const raw = textParts[0];
    const trimmed = raw.trim();
    if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
      try {
        data = JSON.parse(trimmed);
      } catch (_) {
        data = raw;
      }
    } else {
      data = raw;
    }
  } else if (textParts.length > 1) {
    data = textParts.join('\n');
  } else {
    data = null;
  }

  const entry = { isError, result: data };
  if (attachmentsCount > 0) entry.attachments_count = attachmentsCount;
  return entry;
}

class HotplugToolDispatcher {
  constructor(routerClient, catalogManager) {
    this.routerClient = routerClient;
    this.catalogManager = catalogManager;
    this.localToolHandler = () => null;
  }

  async call({ toolId, catalogRevision, arguments: toolArguments }) {
    let descriptor = this.catalogManager.getCachedDescriptor(toolId);
    if (!descriptor) {
      try { await this.catalogManager.getCatalog(true); } catch (_) {}
      descriptor = this.catalogManager.getCachedDescriptor(toolId);
    }
    if (!descriptor) {
      const disabled = this.catalogManager.getDisabledDescriptor(toolId);
      if (disabled) {
        return toolError(
          'TOOL_DISABLED',
          toolPolicy.formatToolDisabledMessage(disabled.originalName, disabled.serverName, this.catalogManager.canSelfManage),
          { requested_tool_id: toolId, server_id: disabled.serverId }
        );
      }
      return toolError(
        'TOOL_NOT_FOUND',
        'This tool is not present in the last cached catalog returned by all_tools. Call all_tools to read the current cache snapshot and select a listed tool.',
        { requested_tool_id: toolId, catalog_revision: String(catalogRevision || '') }
      );
    }

    let currentDescriptor;
    try {
      currentDescriptor = await this.catalogManager.getCurrentServerToolDescriptor(descriptor);
    } catch (error) {
      return toolError(
        'SERVER_CACHE_UNAVAILABLE',
        'Hotplug could not read the selected server cache entry. No upstream MCP request was made.',
        {
          requested_tool_id: toolId,
          server_id: descriptor.serverId,
          error: error instanceof Error ? error.message : String(error)
        }
      );
    }

    if (!currentDescriptor) {
      return toolError(
        'TOOL_NOT_FOUND',
        'The selected tool is no longer present in the selected server cache. Call all_tools to read the latest cached catalog and select a listed tool.',
        { requested_tool_id: toolId, server_id: descriptor.serverId }
      );
    }

    if (currentDescriptor.disabled === true) {
      return toolError(
        'TOOL_DISABLED',
        toolPolicy.formatToolDisabledMessage(descriptor.originalName, descriptor.serverName, this.catalogManager.canSelfManage),
        { requested_tool_id: toolId, server_id: descriptor.serverId }
      );
    }

    const args = toolArguments && typeof toolArguments === 'object' && !Array.isArray(toolArguments)
      ? toolArguments : {};

    const validationErrors = validateSchema(currentDescriptor.inputSchema, args);
    if (validationErrors.length > 0) {
      return toolError(
        'INVALID_ARGUMENTS',
        'Arguments do not match the selected tool inputSchema. Correct the listed paths and retry call_tool.',
        {
          requested_tool_id: toolId,
          server_id: descriptor.serverId,
          validation_errors: validationErrors.slice(0, 50)
        }
      );
    }

    try {
      const response = await this.routerClient.callServerTool(
        descriptor.serverId,
        descriptor.originalName,
        currentDescriptor.serverRevision,
        args
      );
      const result = response && response.result;
      if (!result || typeof result !== 'object') {
        throw new Error('The upstream MCP returned an invalid tools/call result.');
      }

      if (result.isError === true) {
        const errorText = (Array.isArray(result.content) ? result.content : [])
          .filter(item => item && item.type === 'text')
          .map(item => String(item.text || ''))
          .join('\n') + ' ' + JSON.stringify(result.structuredContent || {});

        if (/unknown tool|no such tool|tool\s+(?:not found|not available|disabled)|tool.{0,40}(?:not found|not available|disabled)|method not found|unknown method|инструмент.{0,40}(?:не найден|недоступ|отключ)|(?:не найден|недоступ|отключ).{0,40}инструмент/i.test(errorText)) {
          return toolError(
            'TOOL_NOT_AVAILABLE',
            'The selected upstream tool is no longer available in the cache. Call all_tools to read the latest cached catalog; the Poll Manager updates it on the worker’s independent schedule.',
            { requested_tool_id: toolId, server_id: descriptor.serverId, upstream_message: errorText }
          );
        }

        if (/ошибка вызова|сервер не ответил|econnrefused|econnreset|ehostunreach|enetunreach|ehostdown|eai_again|connection refused|connection reset|failed to fetch|fetch failed|network error|timed out|timeout|aborterror|operation was aborted|socket hang up|socket.*closed|no route to host|broken pipe|upstream.*unavailable/i.test(errorText)) {
          return toolError(
            'UPSTREAM_UNAVAILABLE',
            'The upstream MCP server did not complete this call. The Poll Manager continues its independent health checks; all_tools only reads the latest cached state. Do not automatically repeat a potentially side-effecting operation.',
            { requested_tool_id: toolId, server_id: descriptor.serverId, upstream_message: errorText }
          );
        }
      }
      return result;
    } catch (error) {
      const code = error && typeof error.code === 'string' ? error.code : '';
      if (code === 'TOOL_DISABLED') {
        return toolError('TOOL_DISABLED', error instanceof Error ? error.message : toolPolicy.formatToolDisabledMessage(descriptor.originalName, descriptor.serverName, this.catalogManager.canSelfManage), { requested_tool_id: toolId, server_id: descriptor.serverId });
      }
      if (code === 'TOOL_VERSION_CHANGED') {
        return toolError('CATALOG_CHANGED', 'The selected server changed immediately before dispatch, so no tool call was made. Call all_tools to read the latest cached catalog, then select the tool again.', { requested_tool_id: toolId, server_id: descriptor.serverId });
      }
      if (code === 'TOOL_NOT_AVAILABLE') {
        return toolError('TOOL_NOT_AVAILABLE', 'The selected tool is no longer present in the selected server cache. Call all_tools to read the latest cached catalog.', { requested_tool_id: toolId, server_id: descriptor.serverId });
      }
      if (code === 'INVALID_CACHED_SCHEMA') {
        return toolError('INVALID_CACHED_SCHEMA', 'The cached MCP schema contains invalid parameter-header annotations. No upstream tool call was made.', { requested_tool_id: toolId, server_id: descriptor.serverId });
      }
      return toolError(
        'UPSTREAM_UNAVAILABLE',
        'The upstream MCP could not complete this call. The Poll Manager continues its independent health checks; all_tools only reads the latest cached state.',
        { requested_tool_id: toolId, server_id: descriptor.serverId, error: error instanceof Error ? error.message : String(error) }
      );
    }
  }

  async callBatch({ calls, catalogRevision = '', mode = 'sequential', stopOnError = false, isCancelled = () => false }) {
    if (!Array.isArray(calls) || calls.length === 0) {
      return toolError('INVALID_ARGUMENTS', 'calls must be a non-empty array of tool call items.');
    }
    if (calls.length > MAX_BATCH_CALLS) {
      return toolError(
        'INVALID_ARGUMENTS',
        'calls exceeds maximum batch size of ' + MAX_BATCH_CALLS + '.',
        { requested_count: calls.length, max_batch_calls: MAX_BATCH_CALLS }
      );
    }

    const effectiveMode = mode === 'parallel' ? 'parallel' : 'sequential';
    const shouldStopOnError = effectiveMode === 'sequential' && stopOnError === true;

    if (this.catalogManager.toolIndex.size === 0 && calls.some(item => item && item.tool_id !== 'all_tools' && !String(item.tool_id||'').startsWith('@hotplug/'))) {
      try { await this.catalogManager.getCatalog(true); } catch (_) {}
    }

    const rawResults = new Array(calls.length);
    const executeItem = async (item, index) => {
      if (isCancelled()) return {
        index, ...(item && typeof item.id === 'string' && item.id.trim() ? {id:item.id.trim()} : {}),
        tool_id: item && typeof item.tool_id === 'string' ? item.tool_id.trim() : '',
        ok:false, skipped:true, cancellation:true
      };
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        return {
          index,
          tool_id: '',
          ok: false,
          mcpResult: toolError('INVALID_ARGUMENTS', 'Batch item at index ' + index + ' must be an object.')
        };
      }
      const itemId = typeof item.id === 'string' && item.id.trim() ? item.id.trim() : undefined;
      const toolId = typeof item.tool_id === 'string' ? item.tool_id.trim() : '';
      if (!toolId) {
        return {
          index,
          ...(itemId !== undefined ? { id: itemId } : {}),
          tool_id: '',
          ok: false,
          mcpResult: toolError('INVALID_ARGUMENTS', 'Batch item at index ' + index + ' is missing tool_id.')
        };
      }

      if (toolId === 'all_tools') {
        try {
          const snapshot = await this.catalogManager.getSnapshot(item.arguments === undefined ? {} : item.arguments);
          return {
            index,
            ...(itemId !== undefined ? { id: itemId } : {}),
            tool_id: toolId,
            ok: true,
            mcpResult: {
              content: [{ type: 'text', text: JSON.stringify(snapshot) }],
              structuredContent: snapshot
            }
          };
        } catch (error) {
          return {
            index,
            ...(itemId !== undefined ? { id: itemId } : {}),
            tool_id: toolId,
            ok: false,
            mcpResult: toolError('CATALOG_ERROR', error instanceof Error ? error.message : String(error))
          };
        }
      }

      const itemArgs = item.arguments && typeof item.arguments === 'object' && !Array.isArray(item.arguments)
        ? item.arguments
        : {};
      const itemRevision = typeof item.catalog_revision === 'string' && item.catalog_revision
        ? item.catalog_revision
        : String(catalogRevision || '');

      try {
        const mcpResult = this.localToolHandler(toolId,itemArgs) || await this.call({
          toolId,
          catalogRevision: itemRevision,
          arguments: itemArgs
        });
        return {
          index,
          ...(itemId !== undefined ? { id: itemId } : {}),
          tool_id: toolId,
          ok: mcpResult.isError !== true,
          mcpResult
        };
      } catch (error) {
        return {
          index,
          ...(itemId !== undefined ? { id: itemId } : {}),
          tool_id: toolId,
          ok: false,
          mcpResult: toolError('EXECUTION_FAILED', error instanceof Error ? error.message : String(error))
        };
      }
    };

    if (effectiveMode === 'sequential') {
      let aborted = false;
      for (let i = 0; i < calls.length; i++) {
        if (aborted && !isCancelled()) {
          const item = calls[i];
          const itemId = item && typeof item === 'object' && typeof item.id === 'string' && item.id.trim()
            ? item.id.trim()
            : undefined;
          const toolId = item && typeof item === 'object' && typeof item.tool_id === 'string'
            ? item.tool_id.trim()
            : '';
          rawResults[i] = {
            index: i,
            ...(itemId !== undefined ? { id: itemId } : {}),
            tool_id: toolId,
            ok: false,
            skipped: true
          };
          continue;
        }
        const entry = await executeItem(calls[i], i);
        rawResults[i] = entry;
        if (shouldStopOnError && !entry.ok) {
          aborted = true;
        }
      }
    } else {
      let nextIndex = 0;
      const workerCount = Math.min(MAX_PARALLEL_CONCURRENCY, calls.length);
      const workers = [];
      for (let w = 0; w < workerCount; w++) {
        workers.push((async () => {
          while (true) {
            const current = nextIndex++;
            if (current >= calls.length) break;
            rawResults[current] = await executeItem(calls[current], current);
          }
        })());
      }
      await Promise.all(workers);
    }

    const extraContentBlocks = [];
    const results = [];
    let succeeded = 0;
    let failed = 0;
    let skipped = 0;

    for (let i = 0; i < rawResults.length; i++) {
      const entry = rawResults[i];
      if (entry.skipped) {
        skipped += 1;
        results.push({
          index: entry.index,
          ...(entry.id !== undefined ? { id: entry.id } : {}),
          tool_id: entry.tool_id,
          ok: false,
          skipped: true,
          result: entry.cancellation ? 'Skipped because task cancellation was requested before dispatch.' : 'Skipped because a previous call failed (stop_on_error=true).'
        });
        continue;
      }

      const extracted = extractBatchItemPayload(entry.mcpResult, i, extraContentBlocks);
      const ok = !extracted.isError;
      if (ok) succeeded += 1;
      else failed += 1;

      const out = {
        index: entry.index,
        ...(entry.id !== undefined ? { id: entry.id } : {}),
        tool_id: entry.tool_id,
        ok,
        result: extracted.result
      };
      if (extracted.attachments_count) out.attachments_count = extracted.attachments_count;
      results.push(out);
    }

    const summary = {
      mode: effectiveMode,
      total: calls.length,
      succeeded,
      failed,
      skipped,
      results
    };

    const content = [
      { type: 'text', text: JSON.stringify(summary) },
      ...extraContentBlocks
    ];

    return {
      ...((failed > 0 || skipped > 0) && succeeded === 0 ? { isError: true } : {}),
      content,
      structuredContent: summary
    };
  }
}

module.exports = { HotplugToolDispatcher };