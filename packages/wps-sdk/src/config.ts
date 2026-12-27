export const DEFAULT_API_BASE = 'https://openapi.wps.cn';
export const DEFAULT_AUTH_PATH = '/oauth2/auth';
export const DEFAULT_DEVICE_AUTH_PATH = '/oauth2/device/authorize';
export const DEFAULT_TOKEN_PATH = '/oauth2/token';
export const DEFAULT_REDIRECT_URI = 'http://localhost:18365/callback';

export interface EndpointOverrides {
  apiBase?: string;
  tokenUrl?: string;
  authUrl?: string;
  deviceAuthUrl?: string;
  redirectUri?: string;
}

export interface ResolvedEndpoints {
  apiBase: string;
  tokenUrl: string;
  authUrl: string;
  deviceAuthUrl: string;
  redirectUri: string;
}

function trimRightSlash(s: string): string {
  return s.replace(/\/+$/, '');
}

/** Derive the device authorization endpoint the same way wps365-cli does. */
export function deriveDeviceAuthUrl(authUrl: string): string {
  const trimmed = trimRightSlash(authUrl);
  const base = trimmed.endsWith(DEFAULT_AUTH_PATH) ? trimmed.slice(0, -DEFAULT_AUTH_PATH.length) : trimmed;
  return base + DEFAULT_DEVICE_AUTH_PATH;
}

function pick(override: string | undefined, envVal: string | undefined): string | undefined {
  const v = override ?? envVal;
  if (v === undefined) return undefined;
  const t = String(v).trim();
  return t === '' ? undefined : t;
}

export function resolveEndpoints(env: Record<string, string | undefined>, o: EndpointOverrides = {}): ResolvedEndpoints {
  const apiBase = trimRightSlash(pick(o.apiBase, env.WPS365_API_BASE) ?? DEFAULT_API_BASE) || DEFAULT_API_BASE;
  const tokenUrl = pick(o.tokenUrl, env.WPS365_TOKEN_URL) ?? apiBase + DEFAULT_TOKEN_PATH;
  const authUrl = pick(o.authUrl, env.WPS365_AUTH_URL) ?? apiBase + DEFAULT_AUTH_PATH;
  const deviceAuthUrl = pick(o.deviceAuthUrl, env.WPS365_DEVICE_AUTH_URL) ?? deriveDeviceAuthUrl(authUrl);
  const redirectUri = pick(o.redirectUri, env.WPS365_REDIRECT_URI) ?? DEFAULT_REDIRECT_URI;
  return { apiBase, tokenUrl, authUrl, deviceAuthUrl, redirectUri };
}

/** Parse `30s`, `2m`, `2min`, `1h`, plain milliseconds, or `0`/`none`. */
export function parseDurationMs(value: string | number | null | undefined): number | undefined {
  if (value === null || value === undefined) return undefined;
  if (typeof value === 'number') return Number.isFinite(value) && value > 0 ? value : undefined;
  const raw = String(value).trim().toLowerCase();
  if (raw === '' || raw === '0' || raw === 'none' || raw === 'off') return undefined;
  const m = /^(\d+(?:\.\d+)?)\s*(ms|s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hour|hours)?$/.exec(raw);
  if (!m) return undefined;
  const n = Number.parseFloat(m[1]!);
  const unit = m[2] ?? 'ms';
  const mul = unit === 'ms' ? 1 : unit.startsWith('s') ? 1000 : unit === 'm' || unit.startsWith('min') ? 60_000 : 3_600_000;
  return Math.round(n * mul);
}

/**
 * Normalize scopes like wps365-cli: accept a comma/space separated string or an array,
 * trim, drop empties, deduplicate, sort and join with a single space.
 */
export function normalizeScopes(scopes?: string | string[] | null): string | undefined {
  if (scopes === undefined || scopes === null) return undefined;
  const parts = (Array.isArray(scopes) ? scopes : [scopes])
    .flatMap((s) => String(s).split(/[,\s]+/))
    .map((s) => s.trim())
    .filter((s) => s !== '');
  const unique = [...new Set(parts)].sort();
  return unique.length ? unique.join(' ') : undefined;
}

/** Parse a list of scopes into an array (same normalization as normalizeScopes). */
export function scopeList(scopes?: string | string[] | null): string[] {
  const joined = normalizeScopes(scopes);
  return joined ? joined.split(' ') : [];
}
