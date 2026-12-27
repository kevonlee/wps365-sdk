import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, ErrorCode, ListToolsRequestSchema, McpError } from '@modelcontextprotocol/sdk/types.js';
import { WpsValidationError, type OperationMeta, type WpsClient } from '@wps365/sdk';
import { buildCuratedTools, buildGenericTools, buildOperationTools, type ToolEntry } from './tools.js';

export interface WpsMcpServerOptions {
  client: WpsClient;
  /** Curated command domain prefixes to expose (e.g. ["calendar", "im"]). Omit for all 120. */
  domains?: string[];
  /** Also expose each of the 835 OpenAPI operations as its own tool (large tool list). */
  allOperations?: boolean;
  name?: string;
  version?: string;
}

export function collectToolEntries(options: Pick<WpsMcpServerOptions, 'domains' | 'allOperations'> = {}): ToolEntry[] {
  const entries: ToolEntry[] = [
    ...buildCuratedTools(options.domains),
    ...buildGenericTools(),
  ];
  if (options.allOperations) entries.push(...buildOperationTools());
  const seen = new Set<string>();
  for (const entry of entries) {
    if (seen.has(entry.tool.name)) throw new Error(`duplicate MCP tool name: ${entry.tool.name}`);
    seen.add(entry.tool.name);
  }
  return entries;
}

function formatResult(result: unknown): string {
  if (result === undefined) return 'null';
  if (typeof result === 'string') return result;
  return JSON.stringify(result, null, 2);
}

function compactMeta(meta: OperationMeta): Record<string, unknown> {
  return {
    name: meta.name,
    method: meta.method,
    path: meta.path,
    requestSchema: meta.requestSchema,
    responseSchema: meta.responseSchema,
    streaming: meta.streaming,
    pathParams: meta.pathParams.map((p) => ({ name: p.name, type: p.type, required: p.required })),
    queryParams: meta.queryParams.map((p) => ({ name: p.name, type: p.type, required: p.required })),
    headerParams: meta.headerParams.map((p) => ({ name: p.name, type: p.type, required: p.required })),
  };
}

function extractTokenType(args: Record<string, unknown>): 'delegated' | 'app' | undefined {
  const raw = args.token_type ?? args.tokenType;
  return raw === 'delegated' || raw === 'app' ? raw : undefined;
}

export function createWpsMcpServer(options: WpsMcpServerOptions): Server {
  const { client } = options;
  const entries = collectToolEntries(options);
  const byName = new Map(entries.map((entry) => [entry.tool.name, entry]));
  const server = new Server(
    { name: options.name ?? 'wps365', version: options.version ?? '0.1.0' },
    { capabilities: { tools: {} } },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: entries.map((entry) => entry.tool),
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const name = request.params.name;
    const entry = byName.get(name);
    if (!entry) {
      throw new McpError(ErrorCode.InvalidParams, `tool '${name}' not found: tool not found`);
    }
    const args = (request.params.arguments ?? {}) as Record<string, unknown>;
    const tokenType = extractTokenType(args);
    try {
      let result: unknown;
      switch (entry.kind) {
        case 'curated':
          result = await client.callCurated(entry.def.id, args, { tokenType });
          break;
        case 'api_call': {
          const method = typeof args.method === 'string' ? args.method : '';
          const path = typeof args.path === 'string' ? args.path : '';
          result = await client.apiCall(
            {
              method,
              path,
              pathParams: args.path_params as Record<string, unknown> | undefined,
              query: args.query as Record<string, unknown> | undefined,
              headers: args.headers as Record<string, string> | undefined,
              body: args.body,
              token_type: tokenType,
            },
            { tokenType },
          );
          break;
        }
        case 'search_operations': {
          const found = client.searchOperations(
            typeof args.query === 'string' ? args.query : undefined,
            {
              method: typeof args.method === 'string' ? args.method : undefined,
              limit: typeof args.limit === 'number' ? args.limit : undefined,
              offset: typeof args.offset === 'number' ? args.offset : undefined,
            },
          );
          result = { ...found, items: found.items.map(compactMeta) };
          break;
        }
        case 'describe_operation': {
          const includeDefinitions = args.include_definitions !== false;
          if (typeof args.name === 'string' && args.name.trim() !== '') {
            result = client.describeOperation(args.name.trim(), { includeDefinitions });
          } else if (typeof args.method === 'string' && typeof args.path === 'string') {
            result = client.describeOperation({ method: args.method, path: args.path }, { includeDefinitions });
          } else {
            throw new WpsValidationError('wps_describe_operation requires name, or method and path');
          }
          break;
        }
        case 'auth_status':
          result = await client.authStatus();
          break;
        case 'operation':
          result = await client.callOperation(entry.meta, args, { tokenType });
          break;
      }
      return { content: [{ type: 'text', text: formatResult(result) }] };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return { isError: true, content: [{ type: 'text', text: message }] };
    }
  });

  return server;
}
