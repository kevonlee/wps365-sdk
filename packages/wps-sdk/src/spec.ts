import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { OperationMeta } from './generated/operations.js';

type Json = Record<string, any>;

let cachedSpec: Json | undefined;

/** Load the bundled (patched) OpenAPI document lazily. Node-only helper. */
export function loadOpenApiSpec(): Json {
  if (!cachedSpec) {
    const file = fileURLToPath(new URL('./generated/openapi.json', import.meta.url));
    cachedSpec = JSON.parse(fs.readFileSync(file, 'utf8')) as Json;
  }
  return cachedSpec;
}

export function refName(ref: unknown): string | undefined {
  if (typeof ref !== 'string') return undefined;
  const prefix = '#/components/schemas/';
  return ref.startsWith(prefix) ? ref.slice(prefix.length) : undefined;
}

function walkRefs(schema: unknown, out: Set<string>): void {
  if (!schema || typeof schema !== 'object') return;
  if (Array.isArray(schema)) {
    for (const item of schema) walkRefs(item, out);
    return;
  }
  const obj = schema as Json;
  if (typeof obj.$ref === 'string') {
    const name = refName(obj.$ref);
    if (name) out.add(name);
  }
  for (const [key, value] of Object.entries(obj)) {
    if (key === '$ref') continue;
    walkRefs(value, out);
  }
}

/** Collect transitive component schema definitions referenced by a schema. */
export function collectSchemaDefinitions(schema: unknown): Record<string, unknown> {
  const spec = loadOpenApiSpec();
  const schemas: Json = spec.components?.schemas ?? {};
  const seen = new Set<string>();
  const definitions: Record<string, unknown> = {};
  const queue = new Set<string>();
  walkRefs(schema, queue);
  while (queue.size) {
    const name = queue.values().next().value as string;
    queue.delete(name);
    if (seen.has(name)) continue;
    seen.add(name);
    const def = schemas[name];
    if (def === undefined) continue;
    definitions[name] = def;
    walkRefs(def, queue);
  }
  return definitions;
}

export interface SchemaBundle {
  name?: string;
  schema?: unknown;
  definitions?: Record<string, unknown>;
}

export interface OperationDescription {
  operation: OperationMeta;
  request?: SchemaBundle;
  response?: SchemaBundle;
}

function bundleFor(name: string | undefined, schema: unknown | undefined, includeDefinitions: boolean): SchemaBundle | undefined {
  if (!name && schema === undefined) return undefined;
  const bundle: SchemaBundle = {};
  if (name) bundle.name = name;
  if (schema !== undefined) bundle.schema = schema;
  if (includeDefinitions) {
    const defs = collectSchemaDefinitions(schema ?? (name ? { $ref: `#/components/schemas/${name}` } : undefined));
    if (name && schema !== undefined && defs[name] === undefined) defs[name] = schema;
    if (Object.keys(defs).length) bundle.definitions = defs;
  }
  return bundle;
}

/** Resolve the request/response JSON schemas for an operation from the bundled OpenAPI document. */
export function getOperationSchemas(meta: OperationMeta, options: { includeDefinitions?: boolean } = {}): OperationDescription {
  const includeDefinitions = options.includeDefinitions !== false;
  const spec = loadOpenApiSpec();
  const op = spec.paths?.[meta.path]?.[meta.method.toLowerCase()];
  const schemas: Json = spec.components?.schemas ?? {};

  let request: SchemaBundle | undefined;
  const requestName = meta.requestSchema;
  const requestSchema = requestName
    ? schemas[requestName]
    : op?.requestBody?.content?.['application/json']?.schema ?? op?.requestBody?.content?.['multipart/form-data']?.schema;
  request = bundleFor(requestName, requestSchema, includeDefinitions);

  let response: SchemaBundle | undefined;
  const responseName = meta.responseSchema;
  const ok = op?.responses?.['200'];
  const responseContent = ok?.content ?? {};
  const responseSchema = responseName
    ? schemas[responseName]
    : responseContent['application/json']?.schema ?? (Object.values(responseContent)[0] as Json | undefined)?.schema;
  response = bundleFor(responseName, responseSchema, includeDefinitions);

  return { operation: meta, request, response };
}
