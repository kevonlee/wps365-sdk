import { parseDurationMs, resolveEndpoints, type ResolvedEndpoints } from './config.js';
import { buildCuratedRequest, getCuratedCommand } from './curated-engine.js';
import { WpsApiError, WpsValidationError } from './errors.js';
import type { CuratedCommand } from './generated/curated-catalog.js';
import { CURATED_COMMANDS } from './generated/curated-catalog.js';
import type { CuratedApi, CuratedInputs, CuratedResponses } from './generated/curated-types.js';
import type { GeneratedOperations } from './generated/operation-types.js';
import type { OperationMeta } from './generated/operations.js';
import { OPERATIONS, OPERATION_BY_METHOD_PATH } from './generated/operations.js';
import { WpsOAuth } from './oauth.js';
import { matchOperation, resolveOperationRef, searchOperations, type OperationRef, type SearchOperationsOptions, type SearchOperationsResult } from './operations.js';
import { getOperationSchemas, type OperationDescription } from './spec.js';
import type { ApiCallInput, AuthMode, OpCallOptions, RawRequest, ResponseType, TokenType, WpsClientOptions } from './types.js';
import { withTimeout } from './util.js';

const DEFAULT_USER_AGENT = 'wps365-sdk/0.1.0';
const JSON_CONTENT_TYPES = ['application/json', 'application/problem+json'];

function mergeHeaders(...maps: Array<Record<string, string | undefined> | undefined>): Record<string, string> {
  const merged = new Map<string, { key: string; value: string }>();
  for (const map of maps) {
    if (!map) continue;
    for (const [key, value] of Object.entries(map)) {
      if (value === undefined || value === null) continue;
      merged.set(key.toLowerCase(), { key, value: String(value) });
    }
  }
  const out: Record<string, string> = {};
  for (const { key, value } of merged.values()) out[key] = value;
  return out;
}

function headerValue(headers: Record<string, string>, name: string): string | undefined {
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) if (key.toLowerCase() === lower) return value;
  return undefined;
}

function serializeQuery(query: Record<string, unknown> | undefined): string {
  if (!query) return '';
  const params = new URLSearchParams();
  const append = (key: string, value: unknown): void => {
    if (value === undefined || value === null) return;
    if (Array.isArray(value)) {
      for (const item of value) append(key, item);
      return;
    }
    if (typeof value === 'boolean') params.append(key, value ? 'true' : 'false');
    else if (typeof value === 'object') params.append(key, JSON.stringify(value));
    else params.append(key, String(value));
  };
  // Sort by key like Go's url.Values.Encode, keeping each key's value order.
  for (const key of Object.keys(query).sort()) append(key, query[key]);
  return params.toString();
}

function substitutePath(template: string, params: Record<string, unknown> | undefined, method: string): string {
  const missing: string[] = [];
  const path = template.replace(/\{([^}]+)\}/g, (_all, name: string) => {
    const value = params?.[name];
    if (value === undefined || value === null) {
      missing.push(name);
      return '';
    }
    return encodeURIComponent(String(value));
  });
  if (missing.length) {
    throw new WpsValidationError(`missing path parameter(s) for ${method} ${template}: ${missing.join(', ')}`);
  }
  return path;
}

function isJsonContentType(contentType: string): boolean {
  const lower = contentType.toLowerCase();
  return JSON_CONTENT_TYPES.some((t) => lower.includes(t));
}

function extractErrorFields(parsed: unknown): { code?: number | string; msg?: string } {
  if (!parsed || typeof parsed !== 'object') return {};
  const obj = parsed as Record<string, unknown>;
  const code = typeof obj.code === 'number' || typeof obj.code === 'string' ? obj.code : undefined;
  const msgCandidate = obj.msg ?? obj.message ?? obj.error_description ?? obj.error;
  const msg = typeof msgCandidate === 'string' ? msgCandidate : undefined;
  return { code, msg };
}

/**
 * WPS 365 Open API client.
 *
 * - `client.api` exposes all generated OpenAPI operations (e.g. `client.api.getCalendars({query:{page_size:20}})`).
 * - `client.curated` exposes the 120 curated CLI-equivalent commands (`client.curated.calendar.list(...)`).
 * - `client.request` / `client.apiCall` send arbitrary requests.
 */
export class WpsClient {
  readonly oauth: WpsOAuth;
  readonly endpoints: ResolvedEndpoints;
  readonly userAgent: string;
  readonly timeoutMs?: number;
  private readonly fetchImpl: typeof fetch;
  private _api?: GeneratedOperations;
  private _curated?: CuratedApi;

  constructor(options: WpsClientOptions = {}) {
    const env: Record<string, string | undefined> = { ...process.env, ...(options.env ?? {}) };
    this.fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.userAgent = options.userAgent ?? DEFAULT_USER_AGENT;
    this.timeoutMs = options.timeoutMs ?? parseDurationMs(env.WPS365_TIMEOUT);
    this.oauth = options.oauth ?? new WpsOAuth({
      ...options,
      env,
      fetch: this.fetchImpl,
      userAgent: this.userAgent,
      timeoutMs: this.timeoutMs,
    });
    this.endpoints = this.oauth.endpoints ?? resolveEndpoints(env, options);
  }

  /** Generated operations for every operation in the bundled OpenAPI spec (835 operations). */
  get api(): GeneratedOperations {
    if (!this._api) {
      const ops: Record<string, unknown> = {};
      for (const meta of OPERATIONS) {
        ops[meta.name] = (input?: unknown, options?: OpCallOptions) => this.callOperation(meta, input, options);
      }
      this._api = ops as unknown as GeneratedOperations;
    }
    return this._api;
  }

  /** Alias for `api`. */
  get operations(): GeneratedOperations {
    return this.api;
  }

  /** Curated CLI-style commands, nested by command words (e.g. `curated.calendar.event.create(...)`). */
  get curated(): CuratedApi {
    if (!this._curated) {
      const root: Record<string, any> = {};
      for (const def of CURATED_COMMANDS) {
        const parts = def.command.split(/\s+/);
        let node = root;
        for (let i = 0; i < parts.length - 1; i++) {
          const key = parts[i]!;
          if (!node[key] || typeof node[key] !== 'object') node[key] = {};
          node = node[key];
        }
        const leaf = parts[parts.length - 1]!;
        node[leaf] = (input?: Record<string, unknown>, options?: OpCallOptions) => this.callCurated(def.id, input, options);
      }
      this._curated = root as CuratedApi;
    }
    return this._curated;
  }

  /** Invoke a curated command by id ("calendar.event.create") with its CLI-style inputs. */
  callCurated<K extends keyof CuratedInputs>(id: K, input: CuratedInputs[K], options?: OpCallOptions): Promise<CuratedResponses[K]>;
  callCurated(id: string, input?: Record<string, unknown>, options?: OpCallOptions): Promise<unknown>;
  async callCurated(id: string, input?: Record<string, unknown>, options?: OpCallOptions): Promise<unknown> {
    const cmd: CuratedCommand = getCuratedCommand(id);
    const built = buildCuratedRequest(cmd, input ?? {});
    const tokenType = built.tokenType ?? options?.tokenType;
    return this.request(
      {
        method: built.method,
        path: built.path,
        query: built.query,
        headers: built.headers,
        body: built.hasBody ? built.body : undefined,
      },
      { ...options, tokenType },
    );
  }

  /** Invoke one generated OpenAPI operation. */
  async callOperation(meta: OperationMeta, input?: unknown, options?: OpCallOptions): Promise<any> {
    const data = (input ?? {}) as {
      path?: Record<string, unknown>;
      query?: Record<string, unknown>;
      headers?: Record<string, string>;
      body?: unknown;
    };
    const callOptions = meta.streaming && options?.responseType === undefined
      ? { ...options, responseType: 'stream' as ResponseType }
      : options;
    return this.request(
      {
        method: meta.method,
        path: meta.path,
        pathParams: data.path,
        query: data.query,
        headers: data.headers,
        body: data.body,
      },
      callOptions,
    );
  }

  /**
   * Low-level HTTP request against the WPS API.
   * Handles path substitution, query encoding, auth headers, timeout and response parsing.
   */
  async request(req: RawRequest, options: OpCallOptions = {}): Promise<any> {
    const method = req.method.toUpperCase();
    const path = substitutePath(req.path.startsWith('/') ? req.path : '/' + req.path, req.pathParams, method);
    const queryString = serializeQuery(req.query);
    const url = `${this.endpoints.apiBase}${path}${queryString ? '?' + queryString : ''}`;

    const headers = mergeHeaders(
      { Accept: 'application/json', 'User-Agent': this.userAgent },
      req.headers,
      options.headers,
    );
    let body: BodyInit | undefined;
    if (req.body !== undefined && req.body !== null) {
      if (typeof FormData !== 'undefined' && req.body instanceof FormData) {
        body = req.body;
      } else if (typeof req.body === 'string' || req.body instanceof Uint8Array || (typeof Blob !== 'undefined' && req.body instanceof Blob)) {
        body = req.body as BodyInit;
        if (!headerValue(headers, 'content-type')) headers['Content-Type'] = 'application/json';
      } else {
        body = JSON.stringify(req.body);
        if (!headerValue(headers, 'content-type')) headers['Content-Type'] = 'application/json';
      }
    }

    if (!headerValue(headers, 'authorization')) {
      const { token } = await this.oauth.getAccessToken(req.tokenType ?? options.tokenType ?? 'auto');
      headers['Authorization'] = `Bearer ${token}`;
    }

    const timeoutMs = options.timeoutMs ?? this.timeoutMs;
    const res = await this.fetchImpl(url, {
      method,
      headers,
      body,
      signal: withTimeout(options.signal, timeoutMs),
    });
    return this.handleResponse(res, url, options.responseType ?? 'auto');
  }

  private async handleResponse(res: Response, url: string, responseType: ResponseType): Promise<any> {
    if (responseType === 'response') return res;
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      let parsed: unknown;
      try { parsed = text ? JSON.parse(text) : undefined; } catch { /* keep text */ }
      const { code, msg } = extractErrorFields(parsed);
      const body = parsed !== undefined ? parsed : text;
      const detail = text.trim() || res.statusText;
      throw new WpsApiError(`api request failed with status ${res.status}: ${detail}`, {
        status: res.status,
        statusText: res.statusText,
        body,
        code,
        msg,
        url,
      });
    }
    const contentType = res.headers.get('content-type') ?? '';
    if (responseType === 'stream' || (responseType === 'auto' && contentType.toLowerCase().includes('text/event-stream'))) {
      return res.body;
    }
    const text = await res.text();
    if (responseType === 'text') return text;
    if (responseType === 'json') {
      if (text.trim() === '') return undefined;
      try {
        return JSON.parse(text);
      } catch (err) {
        throw new WpsApiError(`invalid JSON response from ${url}: ${(err as Error).message}`, {
          status: res.status,
          statusText: res.statusText,
          body: text,
          url,
        });
      }
    }
    // auto
    if (text.trim() === '') return undefined;
    if (isJsonContentType(contentType)) {
      try {
        return JSON.parse(text);
      } catch (err) {
        throw new WpsApiError(`invalid JSON response from ${url}: ${(err as Error).message}`, {
          status: res.status,
          statusText: res.statusText,
          body: text,
          url,
        });
      }
    }
    return text;
  }

  /**
   * Call any operation in the bundled OpenAPI spec by method + path.
   * Accepts a templated path with `pathParams`, or a concrete path whose parameter values are
   * extracted from the URL. Throws when no operation matches (like `wps365-cli api`).
   */
  async apiCall(input: ApiCallInput, options: OpCallOptions = {}): Promise<any> {
    const method = (input.method ?? '').toUpperCase();
    if (!method) throw new WpsValidationError('apiCall: method is required');
    if (!input.path) throw new WpsValidationError('apiCall: path is required');
    const path = input.path.split('?')[0]!;
    let meta: OperationMeta | undefined = OPERATION_BY_METHOD_PATH[`${method} ${path}`];
    const pathParams: Record<string, unknown> = { ...(input.pathParams ?? {}) };
    if (!meta) {
      const match = matchOperation(method, path);
      if (!match) throw new WpsValidationError(`no ${method} operation matched path "${path}"`);
      meta = match.meta;
      for (const [key, value] of Object.entries(match.pathParams)) {
        if (pathParams[key] === undefined) pathParams[key] = value;
      }
    }
    const tokenType: TokenType | undefined = input.token_type ?? input.tokenType ?? options.tokenType;
    const callOptions = meta.streaming && options.responseType === undefined
      ? { ...options, responseType: 'stream' as ResponseType }
      : options;
    return this.request(
      {
        method,
        path: meta.path,
        pathParams,
        query: input.query,
        headers: input.headers,
        body: input.body,
      },
      { ...callOptions, tokenType },
    );
  }

  /** Search the bundled OpenAPI operations. */
  searchOperations(query?: string, options?: SearchOperationsOptions): SearchOperationsResult {
    return searchOperations(query, options);
  }

  /** Describe an operation (metadata plus resolved request/response schemas and definitions). */
  describeOperation(ref: OperationRef, options?: { includeDefinitions?: boolean }): OperationDescription {
    const meta = resolveOperationRef(ref);
    if (!meta) {
      throw new WpsValidationError(`unknown operation: ${typeof ref === 'string' ? ref : JSON.stringify(ref)}`);
    }
    return getOperationSchemas(meta, options);
  }

  async authStatus(): Promise<Awaited<ReturnType<WpsOAuth['status']>>> {
    return this.oauth.status();
  }
}
