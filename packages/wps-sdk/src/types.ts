import type { TokenStore } from './token-store.js';
import type { WpsOAuth } from './oauth.js';

export type TokenType = 'delegated' | 'app';
export type AuthMode = TokenType | 'auto';
export type ResponseType = 'auto' | 'json' | 'text' | 'stream' | 'response';

/** Per-call options accepted by generated operations and curated commands. */
export interface OpCallOptions {
  /** Identity to use: delegated user token, app (client_credentials) token, or the client default. */
  tokenType?: TokenType;
  signal?: AbortSignal;
  timeoutMs?: number;
  /** Extra HTTP headers merged over the typed headers. */
  headers?: Record<string, string>;
  /** Response handling. `auto` parses JSON, returns a ReadableStream for SSE, otherwise text. */
  responseType?: ResponseType;
}

export interface WpsClientOptions {
  apiBase?: string;
  tokenUrl?: string;
  authUrl?: string;
  deviceAuthUrl?: string;
  redirectUri?: string;
  clientId?: string;
  clientSecret?: string;
  accessToken?: string;
  mode?: AuthMode;
  timeoutMs?: number;
  userAgent?: string;
  fetch?: typeof fetch;
  env?: Record<string, string | undefined>;
  /** Persistent store for delegated tokens (e.g. FileTokenStore). Defaults to MemoryTokenStore. */
  store?: TokenStore;
  /** Reuse a configured OAuth manager instead of building one from the options above. */
  oauth?: WpsOAuth;
}

export interface RawRequest {
  method: string;
  path: string;
  pathParams?: Record<string, unknown>;
  query?: Record<string, unknown>;
  headers?: Record<string, string>;
  body?: unknown;
  tokenType?: TokenType;
}

export interface ApiCallInput extends RawRequest {
  /** Alias accepted by MCP clients. */
  token_type?: TokenType;
}
