import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FileTokenStore, WpsClient, type WpsClientOptions } from '@wps365/sdk';

export interface McpConfigFile {
  clientId?: string;
  clientSecret?: string;
  apiBase?: string;
  authUrl?: string;
  tokenUrl?: string;
  deviceAuthUrl?: string;
  redirectUri?: string;
  mode?: 'auto' | 'delegated' | 'app';
}

export interface CliConfigSubset {
  clientId?: string;
  apiBase?: string;
  redirectUri?: string;
}

export interface ResolvedMcpConfig {
  configDir: string;
  configFile: string;
  tokenFile: string;
  fileConfig: McpConfigFile;
  cliConfig: CliConfigSubset | undefined;
  cliConfigFile?: string;
}

function clean(v: unknown): string | undefined {
  if (typeof v !== 'string') return undefined;
  const t = v.trim();
  return t === '' ? undefined : t;
}

/** Directory holding wps-mcp's configuration and token store. */
export function resolveMcpConfigDir(env: Record<string, string | undefined> = process.env): string {
  const explicit = clean(env.WPS_MCP_CONFIG_DIR);
  if (explicit) return path.resolve(explicit.replace(/^~(?=$|\/)/, os.homedir()));
  const xdg = clean(env.XDG_CONFIG_HOME);
  if (xdg) return path.join(xdg, 'wps365-mcp');
  return path.join(os.homedir(), '.config', 'wps365-mcp');
}

/** Path to wps365-cli's config.json (used only for non-secret client_id/api_base reuse). */
export function resolveCliConfigFile(env: Record<string, string | undefined> = process.env): string {
  const dir = clean(env.WPS365_CONFIG_DIR);
  if (dir) return path.join(dir.replace(/^~(?=$|\/)/, os.homedir()), 'config.json');
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'wps365-cli', 'config.json');
  }
  if (process.platform === 'win32') {
    const appData = clean(env.APPDATA) ?? path.join(os.homedir(), 'AppData', 'Roaming');
    return path.join(appData, 'wps365-cli', 'config.json');
  }
  const xdg = clean(env.XDG_CONFIG_HOME) ?? path.join(os.homedir(), '.config');
  return path.join(xdg, 'wps365-cli', 'config.json');
}

export function readJsonFile<T>(file: string): T | undefined {
  try {
    const raw = fs.readFileSync(file, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' ? (parsed as T) : undefined;
  } catch {
    return undefined;
  }
}

export function writeJsonFile(file: string, value: unknown, mode = 0o600): void {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(dir, 0o700); } catch { /* best effort */ }
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { mode });
  fs.renameSync(tmp, file);
  try { fs.chmodSync(file, mode); } catch { /* best effort */ }
}

function normalizeFileConfig(raw: Record<string, unknown> | undefined): McpConfigFile {
  if (!raw) return {};
  const out: McpConfigFile = {};
  const map: Array<[keyof McpConfigFile, string]> = [
    ['clientId', 'clientId'],
    ['clientSecret', 'clientSecret'],
    ['apiBase', 'apiBase'],
    ['authUrl', 'authUrl'],
    ['tokenUrl', 'tokenUrl'],
    ['deviceAuthUrl', 'deviceAuthUrl'],
    ['redirectUri', 'redirectUri'],
    ['mode', 'mode'],
  ];
  for (const [key, field] of map) {
    const value = clean(raw[field]);
    if (value !== undefined) (out as Record<string, unknown>)[key] = value;
  }
  if (out.mode !== 'auto' && out.mode !== 'delegated' && out.mode !== 'app') delete out.mode;
  return out;
}

function normalizeCliConfig(raw: Record<string, unknown> | undefined): CliConfigSubset | undefined {
  if (!raw) return undefined;
  const clientId = clean(raw.client_id);
  const apiBase = clean(raw.api_base);
  const redirectUri = clean(raw.redirect_uri);
  if (!clientId && !apiBase && !redirectUri) return undefined;
  return { clientId, apiBase, redirectUri };
}

export function loadMcpConfig(env: Record<string, string | undefined> = process.env): ResolvedMcpConfig {
  const configDir = resolveMcpConfigDir(env);
  const configFile = path.join(configDir, 'config.json');
  const tokenFile = path.join(configDir, 'tokens.json');
  const fileConfig = normalizeFileConfig(readJsonFile<Record<string, unknown>>(configFile));
  const cliConfigFile = resolveCliConfigFile(env);
  const cliConfig = normalizeCliConfig(readJsonFile<Record<string, unknown>>(cliConfigFile));
  return { configDir, configFile, tokenFile, fileConfig, cliConfig, cliConfigFile };
}

export function saveMcpConfig(fileConfig: McpConfigFile, env: Record<string, string | undefined> = process.env): string {
  const { configFile } = loadMcpConfig(env);
  writeJsonFile(configFile, fileConfig);
  return configFile;
}

export interface ClientOverrides {
  clientId?: string;
  clientSecret?: string;
  apiBase?: string;
  mode?: 'auto' | 'delegated' | 'app';
}

/**
 * Build a WpsClient for the MCP server / CLI.
 * Precedence: environment variables > wps-mcp config.json > wps365-cli config.json
 * (client_id/api_base/redirect_uri only; secrets are never read from the CLI store).
 */
export function createConfiguredClient(env: Record<string, string | undefined> = process.env, overrides: ClientOverrides = {}): { client: WpsClient; resolved: ResolvedMcpConfig } {
  const resolved = loadMcpConfig(env);
  const { fileConfig, cliConfig } = resolved;
  const pick = <T>(envValue: string | undefined, ...candidates: Array<T | undefined>): T | undefined => {
    if (envValue !== undefined && envValue.trim() !== '') return undefined; // let the SDK read the env var
    for (const c of candidates) if (c !== undefined) return c;
    return undefined;
  };
  const store = new FileTokenStore(resolved.tokenFile);
  const options: WpsClientOptions = {
    env,
    store,
    apiBase: overrides.apiBase ?? pick(env.WPS365_API_BASE, fileConfig.apiBase, cliConfig?.apiBase),
    authUrl: pick(env.WPS365_AUTH_URL, fileConfig.authUrl),
    tokenUrl: pick(env.WPS365_TOKEN_URL, fileConfig.tokenUrl),
    deviceAuthUrl: pick(env.WPS365_DEVICE_AUTH_URL, fileConfig.deviceAuthUrl),
    redirectUri: pick(env.WPS365_REDIRECT_URI, fileConfig.redirectUri, cliConfig?.redirectUri),
    clientId: overrides.clientId ?? pick(env.WPS365_CLIENT_ID, fileConfig.clientId, cliConfig?.clientId),
    clientSecret: overrides.clientSecret ?? pick(env.WPS365_CLIENT_SECRET, fileConfig.clientSecret),
    mode: overrides.mode ?? pick(env.WPS365_AUTH, fileConfig.mode),
  };
  return { client: new WpsClient(options), resolved };
}
