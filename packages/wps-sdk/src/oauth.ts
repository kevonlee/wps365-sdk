import crypto from 'node:crypto';
import { normalizeScopes, parseDurationMs, resolveEndpoints, type EndpointOverrides, type ResolvedEndpoints } from './config.js';
import { WpsAuthError } from './errors.js';
import { MemoryTokenStore, type StoredToken, type TokenStore } from './token-store.js';
import type { AuthMode, TokenType } from './types.js';
import { sleep, withTimeout } from './util.js';

export const DEVICE_CODE_GRANT_TYPE = 'urn:ietf:params:oauth:grant-type:device_code';
const FALLBACK_INTERVAL_MS = 5_000;
const EXPIRY_SKEW_MS = 60_000;

export interface WpsOAuthOptions extends EndpointOverrides {
  clientId?: string;
  clientSecret?: string;
  /** Direct bearer token; takes precedence over every other credential source (WPS365_ACCESS_TOKEN). */
  accessToken?: string;
  mode?: AuthMode;
  store?: TokenStore;
  fetch?: typeof fetch;
  env?: Record<string, string | undefined>;
  userAgent?: string;
  now?: () => number;
  expirySkewMs?: number;
  timeoutMs?: number;
  /** Test hook; overrides the interval returned by the device authorization response. */
  pollIntervalMs?: number;
  /** Interval increment applied on OAuth `slow_down` (default 5000 ms). */
  slowDownIncrementMs?: number;
}

export interface TokenInfo {
  accessToken: string;
  tokenType?: string;
  refreshToken?: string;
  expiresAt?: number;
  refreshExpiresAt?: number;
  scope?: string;
  raw?: Record<string, unknown>;
}

export interface DeviceAuthorization {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  verificationUriComplete?: string;
  expiresIn: number;
  interval: number;
  raw: Record<string, unknown>;
}

export interface DeviceLoginOptions {
  scopes?: string | string[];
  onPrompt?: (info: DeviceAuthorization) => void | Promise<void>;
  signal?: AbortSignal;
  pollIntervalMs?: number;
}

export interface AuthCodeExchangeOptions {
  code: string;
  redirectUri?: string;
  signal?: AbortSignal;
  /** Persist the resulting token as the delegated token (default true). */
  save?: boolean;
}

export interface DelegatedStatus {
  available: boolean;
  expired: boolean;
  hasRefresh: boolean;
  expiresAt?: string;
  refreshExpiresAt?: string;
  remainingSeconds?: number;
  scope?: string;
}

export interface AuthStatus {
  mode: AuthMode;
  apiBase: string;
  tokenUrl: string;
  authUrl: string;
  deviceAuthUrl: string;
  redirectUri: string;
  clientId?: string;
  clientIdConfigured: boolean;
  clientSecretConfigured: boolean;
  envAccessToken: boolean;
  delegated: DelegatedStatus;
  app: { configured: boolean };
}

export interface TokenResponse {
  access_token: string;
  token_type?: string;
  expires_in?: number | string;
  refresh_token?: string;
  refresh_token_expires_in?: number | string;
  refresh_token_expires_at?: string;
  access_token_expires_at?: string;
  scope?: string;
  [key: string]: unknown;
}

interface FormResult {
  ok: boolean;
  status: number;
  text: string;
  json: Record<string, unknown> | undefined;
}

function clean(value: string | undefined): string | undefined {
  if (value === undefined || value === null) return undefined;
  const t = String(value).trim();
  return t === '' ? undefined : t;
}

function normalizeMode(raw: string | undefined): AuthMode {
  const v = (raw ?? '').trim().toLowerCase();
  if (v === '' || v === 'auto') return 'auto';
  if (v === 'app' || v === 'delegated') return v;
  throw new WpsAuthError(`unknown auth mode "${raw}": expected delegated, app or auto`);
}

function numeric(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) return Number(value);
  return undefined;
}

const USER_AGENT_DEFAULT = 'wps365-sdk/0.1.0';

/**
 * OAuth 2.0 manager for the WPS 365 Open API.
 * Implements app tokens (client_credentials), delegated device-code and authorization-code
 * flows, refresh tokens, and the WPS365_ACCESS_TOKEN override, matching wps365-cli's protocol.
 */
export class WpsOAuth {
  readonly endpoints: ResolvedEndpoints;
  readonly userAgent: string;
  readonly envAccessToken?: string;
  readonly mode: AuthMode;
  readonly clientId?: string;
  readonly clientSecret?: string;
  private readonly store: TokenStore;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly expirySkewMs: number;
  private readonly timeoutMs?: number;
  private readonly pollIntervalMs?: number;
  private readonly slowDownIncrementMs: number;
  private readonly userConfiguredStore: boolean;
  private appToken?: StoredToken;
  private appPending?: Promise<StoredToken>;
  private delegatedPending?: Promise<StoredToken>;

  constructor(options: WpsOAuthOptions = {}) {
    const env = options.env ?? process.env;
    this.endpoints = resolveEndpoints(env, options);
    this.clientId = clean(options.clientId ?? env.WPS365_CLIENT_ID);
    this.clientSecret = clean(options.clientSecret ?? env.WPS365_CLIENT_SECRET);
    this.envAccessToken = clean(options.accessToken ?? env.WPS365_ACCESS_TOKEN);
    this.mode = normalizeMode(options.mode ?? env.WPS365_AUTH);
    this.userConfiguredStore = options.store !== undefined;
    this.store = options.store ?? new MemoryTokenStore();
    this.fetchImpl = options.fetch ?? globalThis.fetch;
    this.now = options.now ?? Date.now;
    this.expirySkewMs = options.expirySkewMs ?? EXPIRY_SKEW_MS;
    this.timeoutMs = options.timeoutMs ?? parseDurationMs(env.WPS365_TIMEOUT);
    this.pollIntervalMs = options.pollIntervalMs;
    this.slowDownIncrementMs = options.slowDownIncrementMs ?? 5_000;
    this.userAgent = options.userAgent ?? USER_AGENT_DEFAULT;
  }

  /** True when tokens survive across processes (a persistent user store was provided). */
  get persistentStore(): boolean {
    return this.userConfiguredStore;
  }

  get timeout(): number | undefined {
    return this.timeoutMs;
  }

  private isExpired(token: StoredToken): boolean {
    if (token.expiresAt === undefined) return false;
    return this.now() + this.expirySkewMs >= token.expiresAt;
  }

  private toStoredToken(data: TokenResponse, previous?: StoredToken, defaultScope?: string): StoredToken {
    const now = this.now();
    const stored: StoredToken = {
      accessToken: data.access_token,
      tokenType: typeof data.token_type === 'string' ? data.token_type : previous?.tokenType,
      raw: { ...data },
    };
    const expiresIn = numeric(data.expires_in);
    if (expiresIn !== undefined) stored.expiresAt = now + expiresIn * 1000;
    else if (typeof data.access_token_expires_at === 'string') {
      const parsed = Date.parse(data.access_token_expires_at);
      if (Number.isFinite(parsed)) stored.expiresAt = parsed;
    }
    if (typeof data.refresh_token === 'string' && data.refresh_token !== '') stored.refreshToken = data.refresh_token;
    else if (previous?.refreshToken) stored.refreshToken = previous.refreshToken;
    const refreshExpiresIn = numeric(data.refresh_token_expires_in);
    if (refreshExpiresIn !== undefined) stored.refreshExpiresAt = now + refreshExpiresIn * 1000;
    else if (typeof data.refresh_token_expires_at === 'string') {
      const parsed = Date.parse(data.refresh_token_expires_at);
      if (Number.isFinite(parsed)) stored.refreshExpiresAt = parsed;
    } else if (previous?.refreshExpiresAt !== undefined) stored.refreshExpiresAt = previous.refreshExpiresAt;
    const scope = typeof data.scope === 'string' && data.scope !== '' ? data.scope : (previous?.scope ?? defaultScope);
    if (scope !== undefined) stored.scope = scope;
    return stored;
  }

  private async postForm(url: string, form: Record<string, string | undefined>, signal?: AbortSignal): Promise<FormResult> {
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries(form)) if (v !== undefined) params.set(k, v);
    const res = await this.fetchImpl(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
        'User-Agent': this.userAgent,
      },
      body: params.toString(),
      signal: withTimeout(signal, this.timeoutMs),
    });
    const text = await res.text();
    let json: Record<string, unknown> | undefined;
    try {
      const parsed = text ? JSON.parse(text) : undefined;
      if (parsed && typeof parsed === 'object') json = parsed as Record<string, unknown>;
    } catch { /* non-JSON error body */ }
    return { ok: res.ok, status: res.status, text, json };
  }

  private async tokenRequest(form: Record<string, string | undefined>, signal?: AbortSignal): Promise<TokenResponse> {
    const result = await this.postForm(this.endpoints.tokenUrl, form, signal);
    const json = result.json;
    if (!result.ok) {
      const code = typeof json?.error === 'string' ? json.error : undefined;
      const description = typeof json?.error_description === 'string' ? json.error_description : undefined;
      throw new WpsAuthError(`token request failed with status ${result.status}: ${result.text.trim().slice(0, 500)}`, {
        status: result.status,
        code,
        description,
      });
    }
    if (!json || typeof json.access_token !== 'string' || json.access_token === '') {
      throw new WpsAuthError('token response missing access_token');
    }
    return json as TokenResponse;
  }

  private requireClientId(): string {
    if (!this.clientId) {
      throw new WpsAuthError(
        "client_id not configured: set WPS365_CLIENT_ID and WPS365_CLIENT_SECRET (or run 'wps365-cli config init' and reuse its client_id)",
      );
    }
    return this.clientId;
  }

  private requireAppCredentials(): { clientId: string; clientSecret: string } {
    const clientId = this.requireClientId();
    if (!this.clientSecret) {
      throw new WpsAuthError('app credentials not configured: set WPS365_CLIENT_ID and WPS365_CLIENT_SECRET');
    }
    return { clientId, clientSecret: this.clientSecret };
  }

  /**
   * Resolve a bearer token.
   * `mode`: delegated | app | auto. `auto` uses the configured default, preferring a stored
   * delegated token and falling back to app credentials when delegated is unavailable.
   */
  async getAccessToken(mode?: AuthMode): Promise<{ token: string; mode: TokenType | 'env' }> {
    const requested = mode ?? 'auto';
    if (this.envAccessToken) {
      return { token: this.envAccessToken, mode: 'env' };
    }
    const effective: AuthMode = requested === 'auto' ? this.mode : requested;
    if (effective === 'app') return { token: await this.appTokenValue(), mode: 'app' };
    if (effective === 'delegated') return { token: await this.delegatedTokenValue(), mode: 'delegated' };
    const stored = await this.store.get('delegated');
    if (stored) {
      try {
        return { token: await this.delegatedTokenValue(), mode: 'delegated' };
      } catch (err) {
        if (!(this.clientId && this.clientSecret)) throw err;
      }
    }
    if (this.clientId && this.clientSecret) return { token: await this.appTokenValue(), mode: 'app' };
    throw new WpsAuthError(
      "no credentials configured: set WPS365_CLIENT_ID and WPS365_CLIENT_SECRET, set WPS365_ACCESS_TOKEN, or log in with the device flow",
    );
  }

  private async appTokenValue(): Promise<string> {
    if (this.appToken && !this.isExpired(this.appToken)) return this.appToken.accessToken;
    if (!this.appPending) {
      this.appPending = this.exchangeClientCredentials()
        .then((token) => {
          this.appToken = token;
          return token;
        })
        .finally(() => {
          this.appPending = undefined;
        });
    }
    return (await this.appPending).accessToken;
  }

  private async delegatedTokenValue(): Promise<string> {
    const stored = await this.store.get('delegated');
    if (!stored) throw new WpsAuthError('delegated token not found: log in with the device flow first');
    if (!this.isExpired(stored)) return stored.accessToken;
    if (stored.refreshToken) {
      const refreshed = await this.refreshDelegated();
      return refreshed.accessToken;
    }
    throw new WpsAuthError('delegated token expired and has no refresh_token: log in again');
  }

  /** client_credentials token exchange. Does not persist the token (cached in memory). */
  async exchangeClientCredentials(signal?: AbortSignal): Promise<StoredToken> {
    const { clientId, clientSecret } = this.requireAppCredentials();
    const data = await this.tokenRequest(
      { grant_type: 'client_credentials', client_id: clientId, client_secret: clientSecret },
      signal,
    );
    return this.toStoredToken(data);
  }

  /** Refresh the stored delegated token using its refresh_token and persist the result. */
  async refreshDelegated(current?: StoredToken, signal?: AbortSignal): Promise<StoredToken> {
    if (!current && this.delegatedPending) return this.delegatedPending;
    const run = async (): Promise<StoredToken> => {
      const stored = current ?? (await this.store.get('delegated'));
      if (!stored) throw new WpsAuthError('delegated token not found: log in with the device flow first');
      if (!stored.refreshToken) throw new WpsAuthError('stored delegated token has no refresh_token: log in again');
      const { clientId, clientSecret } = this.requireAppCredentials();
      const data = await this.tokenRequest(
        {
          grant_type: 'refresh_token',
          refresh_token: stored.refreshToken,
          client_id: clientId,
          client_secret: clientSecret,
        },
        signal,
      );
      const merged = this.toStoredToken(data, stored);
      await this.store.set('delegated', merged);
      return merged;
    };
    if (current) return run();
    this.delegatedPending = run().finally(() => {
      this.delegatedPending = undefined;
    });
    return this.delegatedPending;
  }

  /** Ask the authorization server for a device code. */
  async requestDeviceAuthorization(scopes?: string | string[], signal?: AbortSignal): Promise<DeviceAuthorization> {
    const clientId = this.requireClientId();
    const result = await this.postForm(
      this.endpoints.deviceAuthUrl,
      { client_id: clientId, scope: normalizeScopes(scopes) },
      signal,
    );
    if (!result.ok) {
      const code = typeof result.json?.error === 'string' ? result.json.error : undefined;
      const description = typeof result.json?.error_description === 'string' ? result.json.error_description : undefined;
      throw new WpsAuthError(`device authorization failed with status ${result.status}: ${result.text.trim().slice(0, 500)}`, {
        status: result.status,
        code,
        description,
      });
    }
    const json = result.json ?? {};
    if (typeof json.device_code !== 'string' || json.device_code === '') {
      throw new WpsAuthError('device authorization response missing device_code');
    }
    return {
      deviceCode: json.device_code,
      userCode: typeof json.user_code === 'string' ? json.user_code : '',
      verificationUri: String(json.verification_uri ?? json.verification_url ?? ''),
      verificationUriComplete: typeof (json.verification_uri_complete ?? json.verification_url_complete) === 'string'
        ? String(json.verification_uri_complete ?? json.verification_url_complete)
        : undefined,
      expiresIn: numeric(json.expires_in) ?? 600,
      interval: numeric(json.interval) ?? 5,
      raw: json,
    };
  }

  /**
   * Poll the token endpoint until the device authorization completes.
   * Handles `authorization_pending`, `slow_down`, and terminal OAuth errors.
   */
  async pollDeviceToken(info: DeviceAuthorization, options: { signal?: AbortSignal; pollIntervalMs?: number } = {}): Promise<StoredToken> {
    const clientId = this.requireClientId();
    const deadline = this.now() + Math.max(1, info.expiresIn) * 1000;
    let intervalMs = options.pollIntervalMs ?? this.pollIntervalMs ?? (info.interval > 0 ? info.interval * 1000 : FALLBACK_INTERVAL_MS);
    for (;;) {
      await sleep(intervalMs, options.signal);
      if (this.now() >= deadline) throw new WpsAuthError('device authorization expired before it was approved: run the login again');
      const result = await this.postForm(
        this.endpoints.tokenUrl,
        {
          grant_type: DEVICE_CODE_GRANT_TYPE,
          device_code: info.deviceCode,
          client_id: clientId,
          client_secret: this.clientSecret,
        },
        options.signal,
      );
      if (result.ok) {
        const json = result.json;
        if (!json || typeof json.access_token !== 'string' || json.access_token === '') {
          throw new WpsAuthError('token response missing access_token');
        }
        return this.toStoredToken(json as TokenResponse, undefined, normalizeScopes(info.raw.scope as string | undefined));
      }
      const error = typeof result.json?.error === 'string' ? result.json.error : undefined;
      const description = typeof result.json?.error_description === 'string' ? result.json.error_description : undefined;
      if (error === 'authorization_pending') continue;
      if (error === 'slow_down') {
        intervalMs += this.slowDownIncrementMs;
        continue;
      }
      throw new WpsAuthError(
        `device login failed (${error ?? result.status}): ${description ?? result.text.trim().slice(0, 400)}`,
        { status: result.status, code: error, description },
      );
    }
  }

  /** Device-code login: request a code, surface it to `onPrompt`, poll, and persist the delegated token. */
  async loginWithDevice(options: DeviceLoginOptions = {}): Promise<StoredToken> {
    const info = await this.requestDeviceAuthorization(options.scopes, options.signal);
    await options.onPrompt?.(info);
    const token = await this.pollDeviceToken(info, { signal: options.signal, pollIntervalMs: options.pollIntervalMs });
    await this.store.set('delegated', token);
    return token;
  }

  /** Save an externally obtained token as the delegated token. */
  async saveDelegatedToken(token: StoredToken): Promise<void> {
    await this.store.set('delegated', token);
  }

  async getDelegatedToken(): Promise<StoredToken | undefined> {
    return this.store.get('delegated');
  }

  async logout(): Promise<void> {
    await this.store.delete('delegated');
    this.appToken = undefined;
  }

  /** Build an authorization-code URL (the user visits it in a browser). */
  buildAuthorizationUrl(options: { scopes?: string | string[]; state?: string; redirectUri?: string | null } = {}): { url: string; state: string } {
    const clientId = this.requireClientId();
    const state = options.state ?? crypto.randomBytes(16).toString('hex');
    const params = new URLSearchParams();
    params.set('response_type', 'code');
    params.set('client_id', clientId);
    params.set('redirect_uri', options.redirectUri ?? this.endpoints.redirectUri);
    const scope = normalizeScopes(options.scopes);
    if (scope) params.set('scope', scope);
    params.set('state', state);
    return { url: `${this.endpoints.authUrl}?${params.toString()}`, state };
  }

  /** Exchange an authorization code for tokens (authorization-code grant). */
  async exchangeAuthorizationCode(options: AuthCodeExchangeOptions): Promise<StoredToken> {
    const { clientId, clientSecret } = this.requireAppCredentials();
    const data = await this.tokenRequest(
      {
        grant_type: 'authorization_code',
        code: options.code,
        redirect_uri: options.redirectUri ?? this.endpoints.redirectUri,
        client_id: clientId,
        client_secret: clientSecret,
      },
      options.signal,
    );
    const token = this.toStoredToken(data);
    if (options.save !== false) await this.store.set('delegated', token);
    return token;
  }

  /** Non-secret view of the current configuration and stored delegated token. */
  async status(): Promise<AuthStatus> {
    const stored = await this.store.get('delegated');
    const now = this.now();
    const expired = stored ? this.isExpired(stored) && (stored.expiresAt ?? 0) <= now : false;
    const delegated: DelegatedStatus = {
      available: !!stored,
      expired,
      hasRefresh: !!stored?.refreshToken,
    };
    if (stored?.expiresAt !== undefined) {
      delegated.expiresAt = new Date(stored.expiresAt).toISOString();
      delegated.remainingSeconds = Math.max(0, Math.floor((stored.expiresAt - now) / 1000));
    }
    if (stored?.refreshExpiresAt !== undefined) delegated.refreshExpiresAt = new Date(stored.refreshExpiresAt).toISOString();
    if (stored?.scope) delegated.scope = stored.scope;
    return {
      mode: this.mode,
      apiBase: this.endpoints.apiBase,
      tokenUrl: this.endpoints.tokenUrl,
      authUrl: this.endpoints.authUrl,
      deviceAuthUrl: this.endpoints.deviceAuthUrl,
      redirectUri: this.endpoints.redirectUri,
      clientId: this.clientId,
      clientIdConfigured: !!this.clientId,
      clientSecretConfigured: !!this.clientSecret,
      envAccessToken: !!this.envAccessToken,
      delegated,
      app: { configured: !!(this.clientId && this.clientSecret) },
    };
  }
}
