import { CURATED_COMMANDS, OPERATIONS, type CuratedCommand, type OperationMeta } from '@wps365/sdk';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';

export interface JsonSchema {
  type?: string | string[];
  properties?: Record<string, JsonSchema>;
  required?: string[];
  additionalProperties?: boolean | JsonSchema;
  items?: JsonSchema;
  enum?: unknown[];
  default?: unknown;
  description?: string;
  [key: string]: unknown;
}

export type ToolEntry =
  | { kind: 'curated'; tool: Tool; def: CuratedCommand }
  | { kind: 'api_call'; tool: Tool }
  | { kind: 'search_operations'; tool: Tool }
  | { kind: 'describe_operation'; tool: Tool }
  | { kind: 'auth_status'; tool: Tool }
  | { kind: 'operation'; tool: Tool; meta: OperationMeta };

export function curatedToolName(id: string): string {
  return id.replace(/[^A-Za-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
}

function formatDefault(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((v) => String(v)).join(', ')}]`;
  return String(value);
}

function dispatchValues(def: CuratedCommand): string[] | undefined {
  const dispatch = def.dispatch;
  if (!dispatch) return undefined;
  const values: string[] = [];
  if (dispatch.default !== undefined) values.push(String(dispatch.default));
  for (const route of dispatch.routes) if (!values.includes(route.when)) values.push(route.when);
  return values;
}

function curatedCliUsage(def: CuratedCommand): string {
  const parts = ['wps365-cli', def.command];
  for (const arg of def.args ?? []) if (arg.required) parts.push(`<${arg.name}>`);
  for (const flag of def.flags ?? []) if (flag.required) parts.push(`--${flag.name} ...`);
  return parts.join(' ');
}

function curatedDescription(def: CuratedCommand): string {
  const domain = def.command.split(/\s+/)[0] ?? def.command;
  const lines = [def.summary];
  if (def.description && def.description.trim()) lines.push(def.description.trim());
  lines.push(`等价 CLI：${curatedCliUsage(def)}`);
  lines.push(`出错时可运行 wps365-cli ${domain} --help`);
  return lines.join('\n');
}

function curatedInputSchema(def: CuratedCommand): JsonSchema {
  const properties: Record<string, JsonSchema> = {};
  const required: string[] = [];
  for (const arg of def.args ?? []) {
    properties[arg.name] = {
      type: 'string',
      description: `${arg.required ? '(必填) ' : ''}${arg.description ?? ''}`.trim(),
    };
    if (arg.required) required.push(arg.name);
  }
  const dispatchVals = dispatchValues(def);
  for (const flag of def.flags ?? []) {
    const prop: JsonSchema = {};
    if (flag.type === 'integer') prop.type = 'integer';
    else if (flag.type === 'boolean') prop.type = 'boolean';
    else if (flag.type === 'string[]') { prop.type = 'array'; prop.items = { type: 'string' }; }
    else prop.type = 'string';
    if (flag.default !== undefined) prop.default = flag.default;
    let desc = `${flag.required ? '(必填) ' : ''}${flag.description ?? ''}`;
    if (flag.default !== undefined) desc += `${desc ? ' ' : ''}默认值: ${formatDefault(flag.default)}`;
    if (def.dispatch && def.dispatch.flag === flag.name && dispatchVals) desc += `${desc ? ' ' : ''}可选值: ${dispatchVals.join(', ')}`;
    prop.description = desc.trim();
    properties[flag.name] = prop;
    if (flag.required) required.push(flag.name);
  }
  properties.token_type = {
    type: 'string',
    enum: ['delegated', 'app'],
    description: '映射 CLI --token-type；缺省沿用 WPS365_AUTH / 默认解析逻辑',
  };
  const schema: JsonSchema = { type: 'object', properties, additionalProperties: false };
  if (required.length) schema.required = required;
  return schema;
}

export function buildCuratedTools(domains?: string[]): ToolEntry[] {
  const filter = domains && domains.length ? new Set(domains) : undefined;
  const entries: ToolEntry[] = [];
  for (const def of CURATED_COMMANDS) {
    if (filter && !filter.has(def.command.split(/\s+/)[0] ?? '')) continue;
    entries.push({
      kind: 'curated',
      def,
      tool: {
        name: curatedToolName(def.id),
        description: curatedDescription(def),
        inputSchema: curatedInputSchema(def) as Tool['inputSchema'],
      },
    });
  }
  return entries;
}

function paramType(type: string): JsonSchema {
  if (type === 'number') return { type: 'number' };
  if (type === 'boolean') return { type: 'boolean' };
  if (type === 'array<string>') return { type: 'array', items: { type: 'string' } };
  if (type === 'array<number>') return { type: 'array', items: { type: 'number' } };
  if (type === 'object') return { type: 'object' };
  return { type: 'string' };
}

function paramsObject(params: OperationMeta['pathParams']): JsonSchema | undefined {
  if (!params.length) return undefined;
  const properties: Record<string, JsonSchema> = {};
  const required: string[] = [];
  for (const p of params) {
    const prop: JsonSchema = { ...paramType(p.type), description: p.description ?? `${p.type} (${p.name})` };
    if (p.default !== undefined) prop.default = p.default;
    properties[p.name] = prop;
    if (p.required) required.push(p.name);
  }
  const schema: JsonSchema = { type: 'object', properties, additionalProperties: false };
  if (required.length) schema.required = required;
  return schema;
}

export function buildGenericTools(): ToolEntry[] {
  const tokenType: JsonSchema = {
    type: 'string',
    enum: ['delegated', 'app'],
    description: '本次调用使用的身份：delegated（用户授权令牌）或 app（应用凭证）。缺省沿用 WPS365_AUTH / 自动解析。',
  };
  return [
    {
      kind: 'api_call',
      tool: {
        name: 'wps_api_call',
        description: [
          '调用任意 WPS 365 Open API 操作（内置 OpenAPI 规范共 835 个操作，当前已导入 120 个 curated 常用命令）。',
          '通过 method + path 指定操作；path 可为模板（如 /v7/calendars/{calendar_id}/events/create，配合 path_params）或具体路径。',
          '先用 wps_search_operations 搜索操作，再用 wps_describe_operation 查看参数与请求/响应 JSON Schema。',
          '未知的操作路径会被拒绝（与 wps365-cli api 一致）。',
        ].join('\n'),
        inputSchema: {
          type: 'object',
          properties: {
            method: { type: 'string', enum: ['GET', 'POST', 'DELETE'], description: 'HTTP 方法' },
            path: { type: 'string', description: 'OpenAPI 路径模板或具体路径，例如 /v7/calendars 或 /v7/calendars/{calendar_id}，可带具体参数值' },
            path_params: { type: 'object', additionalProperties: { type: ['string', 'number', 'boolean'] }, description: '路径参数（模板中 {name} 占位符的值）' },
            query: { type: 'object', additionalProperties: true, description: '查询参数（数组会重复同名参数；布尔值序列化为 true/false）' },
            headers: { type: 'object', additionalProperties: { type: 'string' }, description: '额外请求头（如 X-Kso-Id-Type）' },
            body: { description: 'JSON 请求体（字段见 wps_describe_operation 的 request schema）' },
            token_type: tokenType,
          },
          required: ['method', 'path'],
          additionalProperties: false,
        } as Tool['inputSchema'],
      },
    },
    {
      kind: 'search_operations',
      tool: {
        name: 'wps_search_operations',
        description: '按关键字搜索内置 OpenAPI 规范中的全部 835 个操作（匹配操作名、方法、路径、请求/响应 schema 名、scope 和参数名）。返回分页结果；用 offset/limit 翻页。',
        inputSchema: {
          type: 'object',
          properties: {
            query: { type: 'string', description: '空格分隔的关键字，全部匹配；留空列出全部操作' },
            method: { type: 'string', enum: ['GET', 'POST', 'DELETE'], description: '按 HTTP 方法过滤' },
            limit: { type: 'integer', default: 20, minimum: 1, maximum: 256, description: '每页条数，默认 20' },
            offset: { type: 'integer', default: 0, minimum: 0, description: '起始偏移，传上一页的 nextOffset' },
          },
          additionalProperties: false,
        } as Tool['inputSchema'],
      },
    },
    {
      kind: 'describe_operation',
      tool: {
        name: 'wps_describe_operation',
        description: '查看一个 OpenAPI 操作的方法、路径、参数、所需 scope，以及解析后的请求/响应 JSON Schema 与可传递引用的 definitions。用 name（生成的操作名）或 method + path 指定。',
        inputSchema: {
          type: 'object',
          properties: {
            name: { type: 'string', description: '操作名，例如 postCalendarsByCalendarIdEventsCreate（可与 wps_search_operations 的 items[].name 对应）' },
            method: { type: 'string', enum: ['GET', 'POST', 'DELETE'], description: '与 path 搭配使用' },
            path: { type: 'string', description: '操作路径（模板或具体路径），与 method 搭配使用' },
            include_definitions: { type: 'boolean', default: true, description: '是否附带传递引用的 component schema 定义，默认 true' },
          },
          additionalProperties: false,
        } as Tool['inputSchema'],
      },
    },
    {
      kind: 'auth_status',
      tool: {
        name: 'wps_auth_status',
        description: '查看当前 WPS 365 认证状态（不暴露密钥/token）：模式、endpoints、client_id 是否配置、delegated token 是否可用/过期等。',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false } as Tool['inputSchema'],
      },
    },
  ];
}

/** Optional mode: expose every OpenAPI operation as its own MCP tool. */
export function buildOperationTools(): ToolEntry[] {
  const entries: ToolEntry[] = [];
  for (const meta of OPERATIONS) {
    const properties: Record<string, JsonSchema> = {};
    const pathSchema = paramsObject(meta.pathParams);
    if (pathSchema) properties.path = pathSchema;
    const querySchema = paramsObject(meta.queryParams);
    if (querySchema) properties.query = querySchema;
    const headerSchema = paramsObject(meta.headerParams);
    if (headerSchema) properties.headers = headerSchema;
    const required: string[] = [];
    if (pathSchema) required.push('path');
    if (meta.bodyContentTypes.length) {
      properties.body = {
        type: meta.bodyContentTypes.includes('multipart/form-data') && !meta.bodyContentTypes.includes('application/json') ? 'object' : 'object',
        description: `请求体（schema: ${meta.requestSchema ?? meta.bodyContentTypes.join(', ')}）。完整字段定义请调用 wps_describe_operation。`,
      };
      if (meta.requestBodyRequired) required.push('body');
    }
    properties.token_type = { type: 'string', enum: ['delegated', 'app'], description: '调用身份：delegated 或 app；缺省沿用默认解析。' };
    const schema: JsonSchema = { type: 'object', properties, additionalProperties: false };
    if (required.length) schema.required = required;
    const description = [
      `${meta.method} ${meta.path}`,
      `${meta.requestSchema ? `请求 schema: ${meta.requestSchema}; ` : ''}${meta.responseSchema ? `响应 schema: ${meta.responseSchema}` : ''}`.trim(),
      meta.delegatedScopes.length ? `scope: ${meta.delegatedScopes.join(', ')}` : '',
      '请求体字段与参数细节可用 wps_describe_operation 查看。',
    ].filter(Boolean).join('\n');
    entries.push({
      kind: 'operation',
      meta,
      tool: {
        name: `wps_${meta.name}`,
        description,
        inputSchema: schema as Tool['inputSchema'],
      },
    });
  }
  return entries;
}
