import {
  OPERATIONS,
  OPERATION_BY_METHOD_PATH,
  OPERATION_BY_NAME,
  type OperationMeta,
} from './generated/operations.js';

export { OPERATIONS, OPERATION_BY_METHOD_PATH, OPERATION_BY_NAME };
export type { OperationMeta };

export interface OperationMatch {
  meta: OperationMeta;
  pathParams: Record<string, string>;
}

function safeDecode(s: string): string {
  try { return decodeURIComponent(s); } catch { return s; }
}

/**
 * Resolve a method + concrete or templated path against the bundled OpenAPI operations.
 * A concrete path (with actual path parameter values) is matched against templates.
 */
export function matchOperation(method: string, path: string): OperationMatch | undefined {
  const m = method.toUpperCase();
  const cleanPath = path.split('?')[0]!;
  const exact = OPERATION_BY_METHOD_PATH[`${m} ${cleanPath}`];
  if (exact) return { meta: exact, pathParams: {} };
  const concrete = cleanPath.split('/');
  let best: (OperationMatch & { staticSegments: number }) | undefined;
  for (const meta of OPERATIONS) {
    if (meta.method !== m) continue;
    const template = meta.path.split('/');
    if (template.length !== concrete.length) continue;
    const params: Record<string, string> = {};
    let staticSegments = 0;
    let ok = true;
    for (let i = 0; i < template.length; i++) {
      const t = template[i]!;
      const c = concrete[i]!;
      if (t.startsWith('{') && t.endsWith('}')) {
        if (c === '') { ok = false; break; }
        params[t.slice(1, -1)] = safeDecode(c);
      } else if (t === c) {
        staticSegments++;
      } else {
        ok = false;
        break;
      }
    }
    if (!ok) continue;
    if (!best || staticSegments > best.staticSegments) best = { meta, pathParams: params, staticSegments };
  }
  return best ? { meta: best.meta, pathParams: best.pathParams } : undefined;
}

export interface SearchOperationsOptions {
  method?: string;
  limit?: number;
  offset?: number;
}

export interface SearchOperationsResult {
  total: number;
  offset: number;
  limit: number;
  nextOffset: number | null;
  items: OperationMeta[];
}

/** Full-text search over operation names, methods, paths, schema names, scopes and parameter names. */
export function searchOperations(query: string | undefined, options: SearchOperationsOptions = {}): SearchOperationsResult {
  const limit = Math.max(1, Math.min(256, options.limit ?? 20));
  const offset = Math.max(0, options.offset ?? 0);
  const method = options.method?.toUpperCase();
  const tokens = (query ?? '').toLowerCase().split(/\s+/).filter(Boolean);
  const matched: OperationMeta[] = [];
  for (const meta of OPERATIONS) {
    if (method && meta.method !== method) continue;
    if (tokens.length) {
      const haystack = [
        meta.name, meta.method, meta.path, meta.requestSchema ?? '', meta.responseSchema ?? '',
        ...meta.pathParams.map((p) => p.name), ...meta.queryParams.map((p) => p.name), ...meta.headerParams.map((p) => p.name),
        ...meta.appScopes, ...meta.delegatedScopes,
      ].join(' ').toLowerCase();
      if (!tokens.every((t) => haystack.includes(t))) continue;
    }
    matched.push(meta);
  }
  const items = matched.slice(offset, offset + limit);
  const nextOffset = offset + items.length < matched.length ? offset + items.length : null;
  return { total: matched.length, offset, limit, nextOffset, items };
}

export type OperationRef = string | { name?: string; method?: string; path?: string };

/** Resolve an operation from its generated name, or from method + path (template or concrete). */
export function resolveOperationRef(ref: OperationRef): OperationMeta | undefined {
  if (typeof ref === 'string') {
    return OPERATION_BY_NAME[ref] ?? matchOperation('', ref)?.meta;
  }
  if (ref.name) return OPERATION_BY_NAME[ref.name];
  if (ref.method && ref.path) {
    const exact = OPERATION_BY_METHOD_PATH[`${ref.method.toUpperCase()} ${ref.path}`];
    if (exact) return exact;
    return matchOperation(ref.method, ref.path)?.meta;
  }
  return undefined;
}
