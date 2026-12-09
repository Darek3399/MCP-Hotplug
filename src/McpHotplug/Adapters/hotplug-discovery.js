'use strict';

const PATH_SCHEMA = {
  type: 'string',
  minLength: 1,
  maxLength: 1024,
  description: 'MCP server ID or category path, e.g. filesystem or unreal/EditorToolset/StaticMeshToolset. Escape literal slashes as %2F and percent signs as %25.'
};

const INPUT_SCHEMA = {
  type: 'object',
  properties: {
    tool_id: { type: 'string', minLength: 1, description: 'Exact ID from a branch or search. Returns the command schema.' },
    path: PATH_SCHEMA,
    paths: {
      type: 'array',
      items: PATH_SCHEMA,
      maxItems: 50,
      description: 'Select multiple server or category paths in one call.'
    },
    search: {
      type: 'string',
      maxLength: 256,
      description: 'Case-insensitive substring in tool names or descriptions. Searches all enabled servers unless paths are supplied.'
    },
    format: {
      type: 'string',
      enum: ['compact', 'full'],
      description: 'Use full with path or search for the matching command schemas. With no selector, returns the overview.'
    }
  },
  additionalProperties: false
};

const DESCRIPTION =
  'Live gateway to all connected local and remote MCP servers (e.g. Unreal, Blender, Filesystem, etc.). ' +
  'Always call all_tools({}) or search here before saying you lack access to an app or tool. ' +
  'Open a path or search by name to get ready-to-use tool IDs, e.g. {"search":"GetCurrentLevel"}. ' +
  'Pass {"tool_id":"<returned ID>"} for its complete input schema.';

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function formatSchemaType(prop) {
  if (prop === false) return 'never';
  if (!isPlainObject(prop)) return 'any';
  if (typeof prop.$ref === 'string') return prop.$ref;

  if (Array.isArray(prop.enum) && prop.enum.length > 0) {
    return prop.enum.map(v => JSON.stringify(v)).join('|');
  }
  if (prop.const !== undefined) {
    return JSON.stringify(prop.const);
  }

  for (const unionKey of ['anyOf', 'oneOf', 'allOf']) {
    if (Array.isArray(prop[unionKey]) && prop[unionKey].length > 0) {
      const parts = prop[unionKey].map(sub => {
        if (isPlainObject(sub) && sub.type === 'null') return 'null';
        return formatSchemaType(sub);
      });
      return [...new Set(parts)].join(unionKey === 'allOf' ? '&' : '|');
    }
  }

  const rawType = prop.type;
  if (Array.isArray(rawType)) {
    return rawType.map(t => formatSchemaType({ ...prop, type: t })).join('|');
  }

  if (rawType === 'array') {
    const itemType = isPlainObject(prop.items) ? formatSchemaType(prop.items) : 'any';
    const needsParens = itemType.includes('|') || itemType.includes(' ');
    return (needsParens ? '(' + itemType + ')' : itemType) + '[]';
  }

  if (rawType === 'object' || isPlainObject(prop.properties)) {
    if (isPlainObject(prop.properties) && Object.keys(prop.properties).length > 0) {
      return '{' + formatPropsList(prop.properties, prop.required, false) + '}';
    }
    return 'object';
  }

  return shortTypeName(rawType);
}

function shortTypeName(t) {
  if (t === 'string') return 'str';
  if (t === 'integer') return 'int';
  if (t === 'number') return 'num';
  if (t === 'boolean') return 'bool';
  if (t === 'null') return 'null';
  if (t === 'object') return 'object';
  if (t === 'array') return 'any[]';
  return typeof t === 'string' && t ? t : 'any';
}

function formatPropsList(properties, requiredList, includeParamHints = true) {
  if (!isPlainObject(properties)) return '';
  const reqSet = new Set(Array.isArray(requiredList) ? requiredList : []);
  const parts = [];

  const names = new Set([...Object.keys(properties), ...reqSet]);
  for (const name of names) {
    const prop = Object.hasOwn(properties, name) ? properties[name] : undefined;
    const isReq = reqSet.has(name);
    const hasDefault = isPlainObject(prop) && prop.default !== undefined;
    const typeStr = formatSchemaType(prop);
    const optMarker = !isReq && !hasDefault ? '?' : '';
    const defaultValue = hasDefault ? JSON.stringify(prop.default) : '';
    const defSuffix = !hasDefault ? '' : isReq ? ' /* default ' + defaultValue + ' */' : '=' + defaultValue;
    let hintSuffix = '';
    if (includeParamHints && isPlainObject(prop) && typeof prop.description === 'string' && prop.description.trim()) {
      const cleanHint = prop.description.trim().replace(/\s+/g, ' ');
      if (cleanHint.length <= 80) {
        hintSuffix = ' /* ' + cleanHint + ' */';
      }
    }
    const label = /^[A-Za-z_$][\w$]*$/.test(name) ? name : JSON.stringify(name);
    parts.push(label + optMarker + ':' + typeStr + defSuffix + hintSuffix);
  }
  return parts.join(', ');
}

function schemaToSignature(inputSchema) {
  if (!isPlainObject(inputSchema)) return '()';
  const props = isPlainObject(inputSchema.properties) ? inputSchema.properties : {};
  const signature = '(' + formatPropsList(props, inputSchema.required, true) + ')';
  const constraints = [];
  for (const key of ['oneOf', 'anyOf', 'allOf']) {
    if (Array.isArray(inputSchema[key])) {
      constraints.push(key + '[' + inputSchema[key].map(formatSchemaType).join(', ') + ']');
    }
  }
  return [signature, ...constraints].join(' ');
}

function compactTool(toolId, schema, description) {
  return { tool_id: toolId, args: schemaToSignature(schema), description };
}

function quoteToon(value) {
  return JSON.stringify(value).replace(/\\(?:\\|b|f)/g, escape => {
    if (escape === '\\b') return '\\u0008';
    if (escape === '\\f') return '\\u000C';
    return escape;
  });
}

function formatToonKey(key) {
  return /^[A-Za-z_][A-Za-z0-9_.]*$/.test(key) ? key : quoteToon(key);
}

function formatToonScalar(value) {
  if (value === null || typeof value !== 'string') {
    if (typeof value !== 'number' || !Number.isFinite(value)) return JSON.stringify(value);
    const [digits, exponent] = String(value).split('e');
    if (exponent === undefined) return digits;
    const sign = digits.startsWith('-') ? '-' : '';
    const [integer, fraction = ''] = digits.slice(sign.length).split('.');
    const point = integer.length + Number(exponent);
    const symbols = integer + fraction;
    if (point <= 0) return sign + '0.' + '0'.repeat(-point) + symbols;
    if (point >= symbols.length) return sign + symbols + '0'.repeat(point - symbols.length);
    return sign + symbols.slice(0, point) + '.' + symbols.slice(point);
  }
  const needsQuotes = !value || value.trim() !== value ||
    /^[-#\uFEFF]/.test(value) || /[:,"\\{}\[\]\u0000-\u001f]/.test(value) ||
    /^(?:true|false|null|[+-]?\d+(?:\.\d+)?(?:e[+-]?\d+)?)$/i.test(value);
  return needsQuotes ? quoteToon(value) : value;
}

function isScalar(value) {
  return value === null || typeof value !== 'object';
}

// Encode uniform rows as tables, and use the standard list form for mixed rows.
function tableColumns(rows, keys) {
  if (!keys.length || !rows.every(row => isPlainObject(row) &&
    Object.keys(row).length === keys.length && keys.every(key => Object.hasOwn(row, key)))) {
    return null;
  }
  const columns = [];
  for (const key of keys) {
    const cells = rows.map(row => row[key]);
    if (cells.every(isScalar)) {
      columns.push({ key });
    } else {
      const first = cells[0];
      if (!isPlainObject(first)) return null;
      const children = tableColumns(cells, Object.keys(first));
      if (!children) return null;
      columns.push({ key, children });
    }
  }
  return columns;
}

function columnHeader(column) {
  const name = formatToonKey(column.key);
  return column.children ? name + '{' + column.children.map(columnHeader).join(',') + '}' : name;
}

function tableCells(row, columns) {
  return columns.flatMap(({key, children}) =>
    children ? tableCells(row[key], children) : [formatToonScalar(row[key])]);
}

function encodeToon(value) {
  const lines = [];
  function write(node, depth, key, listItem = false) {
    const indent = '  '.repeat(depth);
    const prefix = indent + (listItem ? '- ' : '');
    if (Array.isArray(node)) {
      const header = (key ?? '') + '[' + node.length + ']';
      if (node.length === 0) {
        lines.push(prefix + (listItem ? '[0]:' : key === undefined ? '[]' : key + ': []'));
      } else if (node.every(isScalar)) {
        lines.push(prefix + header + ': ' + node.map(formatToonScalar).join(','));
      } else {
        const first = node[0];
        const columns = !listItem && isPlainObject(first) && tableColumns(node, Object.keys(first));
        if (columns) {
          lines.push(prefix + header + '{' + columns.map(columnHeader).join(',') + '}:');
          for (const row of node) lines.push(indent + '  ' + tableCells(row, columns).join(','));
        } else {
          lines.push(prefix + header + ':');
          for (const item of node) write(item, depth + 1, undefined, true);
        }
      }
    } else if (isScalar(node)) {
      lines.push(prefix + (key === undefined ? '' : key + ': ') + formatToonScalar(node));
    } else {
      const entries = Object.entries(node).filter(([, field]) => field !== undefined);
      if (listItem) {
        if (entries.length === 0) {
          lines.push(indent + '-');
          return;
        }
        const [[firstKey, firstValue], ...rest] = entries;
        const start = lines.length;
        write(firstValue, depth + 1, formatToonKey(firstKey));
        lines[start] = prefix + lines[start].slice(indent.length + 2);
        for (const [name, field] of rest) write(field, depth + 1, formatToonKey(name));
      } else {
        if (key !== undefined) lines.push(prefix + key + ':');
        for (const [name, field] of entries) {
          write(field, depth + (key === undefined ? 0 : 1), formatToonKey(name));
        }
      }
    }
  }
  write(value, 0);
  return lines.join('\n');
}

function nestedToolId(serverId, leaf) {
  // A literal slash cannot occur in an encoded top-level tool name.
  const path = require('./mcp-tool-policy').splitPath(leaf.policyPath).slice(1);
  return encodeURIComponent(serverId) + '::/' + path.map(encodeURIComponent).join('/');
}

module.exports = {
  nestedToolId,
  INPUT_SCHEMA,
  DESCRIPTION,
  schemaToSignature,
  compactTool,
  encodeToon
};
