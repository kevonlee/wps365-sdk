#!/usr/bin/env node
import { spawn } from 'node:child_process';
import process from 'node:process';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { WpsValidationError } from '@wps365/sdk';
import {
  createConfiguredClient,
  loadMcpConfig,
  saveMcpConfig,
  type McpConfigFile,
} from './config.js';
import { randomHttpToken, startHttpServer } from './http.js';
import { collectToolEntries, createWpsMcpServer } from './server.js';

const VERSION = '0.1.0';

const HELP = `wps-mcp ${VERSION} — WPS 365 MCP server (curated commands + full Open API)

Usage:
  wps-mcp serve [options]              Start the MCP server
      --transport stdio|http           Transport (default stdio)
      --host HOST --port PORT          HTTP listen address (default 127.0.0.1:8765)
      --listen HOST:PORT               Shorthand for --host/--port
      --http-token TOKEN               Bearer token required on the HTTP endpoint
                                       (default: WPS_MCP_HTTP_TOKEN or a random token printed on stderr)
      --cors-origin ORIGIN             Allow browser CORS from ORIGIN
      --domains a,b                    Only expose curated commands for these domains
      --all-operations                 Also expose each of the 835 OpenAPI operations as a tool
  wps-mcp login [options]              Log in with the OAuth device-code flow
      --device                         Use the device-code flow (default)
      --scopes a,b,c                   Requested scopes (comma separated)
      --no-browser                     Do not try to open the verification URL
      --client-id ID --client-secret SECRET   One-off credentials (prefer env/config)
  wps-mcp logout                       Remove the stored delegated token
  wps-mcp status                       Show auth/config status (no secrets)
  wps-mcp config path                  Show config/token file locations
  wps-mcp config get                   Show stored config (client secret masked) + auth status
  wps-mcp config set [options]         Store settings in config.json (0600)
      --client-id --client-secret --api-base --auth-url --token-url
      --device-auth-url --redirect-uri --mode auto|delegated|app
  wps-mcp tools [--json]               List MCP tools (same filters as serve)
  wps-mcp --version | --help

Environment (same names as wps365-cli, plus wps-mcp specifics):
  WPS365_ACCESS_TOKEN                  Direct bearer token (overrides all other credentials)
  WPS365_CLIENT_ID / WPS365_CLIENT_SECRET   OAuth application credentials
  WPS365_AUTH                          auto | delegated | app (default auto)
  WPS365_API_BASE                      API base URL (default https://openapi.wps.cn)
  WPS365_AUTH_URL / WPS365_TOKEN_URL / WPS365_DEVICE_AUTH_URL / WPS365_REDIRECT_URI
  WPS365_TIMEOUT                       HTTP timeout (e.g. 30s, 2m; 0/none = no timeout)
  WPS_MCP_CONFIG_DIR                   Config/token directory (default ~/.config/wps365-mcp)
  WPS_MCP_HTTP_TOKEN                   Bearer token for the HTTP transport

Examples:
  wps-mcp login --device
  wps-mcp serve
  claude mcp add wps-mcp -- wps-mcp serve --transport stdio
  wps-mcp serve --transport http --host 127.0.0.1 --port 8765
`;

interface ParsedArgs {
  positionals: string[];
  flags: Record<string, string | boolean>;
}

function parseArgs(argv: string[], booleanFlags: string[] = []): ParsedArgs {
  const bool = new Set(booleanFlags);
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i]!;
    if (tok === '-h' || tok === '--help') { flags.help = true; continue; }
    if (tok.startsWith('--')) {
      const eq = tok.indexOf('=');
      if (eq >= 0) {
        const name = tok.slice(2, eq);
        const value = tok.slice(eq + 1);
        flags[name] = bool.has(name) ? value === 'true' || value === '1' : value;
        continue;
      }
      const name = tok.slice(2);
      if (bool.has(name)) { flags[name] = true; continue; }
      const value = argv[++i];
      if (value === undefined) throw new WpsValidationError(`missing value for --${name}`);
      flags[name] = value;
      continue;
    }
    if (tok.startsWith('-') && tok.length > 1) throw new WpsValidationError(`unknown option ${tok}`);
    positionals.push(tok);
  }
  return { positionals, flags };
}

function str(flags: Record<string, string | boolean>, name: string): string | undefined {
  const v = flags[name];
  return typeof v === 'string' ? v : undefined;
}

function printJson(value: unknown): void {
  console.log(JSON.stringify(value, null, 2));
}

function openBrowser(url: string): void {
  try {
    const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'cmd' : 'xdg-open';
    const args = process.platform === 'win32' ? ['/c', 'start', '', url] : [url];
    const child = spawn(cmd, args, { stdio: 'ignore', detached: true });
    child.on('error', () => { /* browser open is best effort */ });
    child.unref();
  } catch { /* best effort */ }
}

function splitListen(value: string): [string, number] {
  const idx = value.lastIndexOf(':');
  if (idx < 0) return [value, 8765];
  const host = value.slice(0, idx).replace(/^\[|\]$/g, '') || '127.0.0.1';
  const port = Number(value.slice(idx + 1));
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new WpsValidationError(`invalid --listen ${value}`);
  return [host, port];
}

function maskConfig(file: McpConfigFile): Record<string, unknown> {
  return { ...file, clientSecret: file.clientSecret ? '***' : undefined };
}

async function cmdServe(argv: string[]): Promise<void> {
  const { flags } = parseArgs(argv, ['all-operations', 'help']);
  if (flags.help) { console.log(HELP); return; }
  const domains = str(flags, 'domains')?.split(',').map((s) => s.trim()).filter(Boolean);
  const allOperations = flags['all-operations'] === true;
  const { client, resolved } = createConfiguredClient(process.env);
  const factory = () => createWpsMcpServer({ client, domains, allOperations });
  const toolCount = collectToolEntries({ domains, allOperations }).length;
  const transportName = str(flags, 'transport') ?? (str(flags, 'listen') ? 'http' : 'stdio');

  if (transportName === 'stdio') {
    const server = factory();
    const transport = new StdioServerTransport();
    await server.connect(transport);
    console.error(`wps-mcp ${VERSION}: stdio MCP server ready (${toolCount} tools; config dir ${resolved.configDir})`);
    process.on('SIGINT', () => process.exit(0));
    process.on('SIGTERM', () => process.exit(0));
    await new Promise<void>(() => {});
    return;
  }
  if (transportName === 'http') {
    let host = str(flags, 'host') ?? '127.0.0.1';
    let port = str(flags, 'port') !== undefined ? Number(str(flags, 'port')) : 8765;
    const listen = str(flags, 'listen');
    if (listen) [host, port] = splitListen(listen);
    if (!Number.isInteger(port) || port < 0 || port > 65535) throw new WpsValidationError(`invalid --port ${port}`);
    const token = str(flags, 'http-token') ?? process.env.WPS_MCP_HTTP_TOKEN?.trim() ?? randomHttpToken();
    const corsOrigin = str(flags, 'cors-origin');
    const running = await startHttpServer({ createServer: factory, host, port, token, corsOrigin });
    console.error(`wps-mcp ${VERSION}: Streamable HTTP MCP server listening on ${running.url}`);
    console.error(`  tools: ${toolCount}${allOperations ? ' (including all OpenAPI operations)' : ''}; config dir: ${resolved.configDir}`);
    if (!str(flags, 'http-token') && !process.env.WPS_MCP_HTTP_TOKEN) {
      console.error(`  Authorization: Bearer ${token}`);
    } else {
      console.error('  Authorization: Bearer <configured token>');
    }
    await new Promise<void>((resolve) => {
      const stop = () => { void running.close().then(resolve); };
      process.on('SIGINT', stop);
      process.on('SIGTERM', stop);
    });
    return;
  }
  throw new WpsValidationError(`unknown transport "${transportName}" (expected stdio or http)`);
}

async function cmdLogin(argv: string[]): Promise<void> {
  const { flags } = parseArgs(argv, ['device', 'no-browser', 'help']);
  if (flags.help) { console.log(HELP); return; }
  const overrides = {
    clientId: str(flags, 'client-id'),
    clientSecret: str(flags, 'client-secret'),
  };
  const { client, resolved } = createConfiguredClient(process.env, overrides);
  const scopes = str(flags, 'scopes');
  const token = await client.oauth.loginWithDevice({
    scopes,
    onPrompt: (info) => {
      const url = info.verificationUriComplete || info.verificationUri;
      console.error('Logging in with device code flow...');
      console.error(`  URL:  ${url}`);
      if (info.userCode) console.error(`  Code: ${info.userCode}`);
      if (!flags['no-browser'] && url) openBrowser(url);
    },
  });
  const status = await client.authStatus();
  printJson({
    status: 'success',
    mode: 'delegated',
    access_token_expires_at: status.delegated.expiresAt ?? null,
    granted_scopes: token.scope ?? null,
    token_store: resolved.tokenFile,
  });
}

async function cmdLogout(): Promise<void> {
  const { client, resolved } = createConfiguredClient(process.env);
  await client.oauth.logout();
  printJson({ status: 'success', message: 'delegated token removed', token_store: resolved.tokenFile });
}

async function cmdStatus(): Promise<void> {
  const { client, resolved } = createConfiguredClient(process.env);
  const status = await client.authStatus();
  printJson({
    ...status,
    config_dir: resolved.configDir,
    config_file: resolved.configFile,
    token_store: resolved.tokenFile,
    cli_config_reused: resolved.cliConfig
      ? { client_id: resolved.cliConfig.clientId, api_base: resolved.cliConfig.apiBase, redirect_uri: resolved.cliConfig.redirectUri }
      : null,
  });
}

async function cmdConfig(argv: string[]): Promise<void> {
  const [sub, ...rest] = argv;
  if (!sub || sub === '--help' || sub === '-h') { console.log(HELP); return; }
  if (sub === 'path') {
    const resolved = loadMcpConfig(process.env);
    printJson({
      config_dir: resolved.configDir,
      config_file: resolved.configFile,
      token_file: resolved.tokenFile,
      cli_config_file: resolved.cliConfigFile,
    });
    return;
  }
  if (sub === 'get') {
    const { client, resolved } = createConfiguredClient(process.env);
    printJson({
      config_file: resolved.configFile,
      file: maskConfig(resolved.fileConfig),
      cli_config_reused: resolved.cliConfig ?? null,
      effective: await client.authStatus(),
    });
    return;
  }
  if (sub === 'set') {
    const { flags } = parseArgs(rest, ['help']);
    if (flags.help) { console.log(HELP); return; }
    const mapping: Array<[string, keyof McpConfigFile]> = [
      ['client-id', 'clientId'],
      ['client-secret', 'clientSecret'],
      ['api-base', 'apiBase'],
      ['auth-url', 'authUrl'],
      ['token-url', 'tokenUrl'],
      ['device-auth-url', 'deviceAuthUrl'],
      ['redirect-uri', 'redirectUri'],
      ['mode', 'mode'],
    ];
    const resolved = loadMcpConfig(process.env);
    const next: McpConfigFile = { ...resolved.fileConfig };
    let changed = false;
    for (const [flag, field] of mapping) {
      const value = str(flags, flag);
      if (value === undefined) continue;
      changed = true;
      const trimmed = value.trim();
      if (trimmed === '') delete next[field];
      else (next as Record<string, unknown>)[field] = trimmed;
    }
    if (next.mode !== undefined && !['auto', 'delegated', 'app'].includes(next.mode)) {
      throw new WpsValidationError('--mode must be auto, delegated or app');
    }
    if (!changed) throw new WpsValidationError('nothing to set (use --client-id, --client-secret, --api-base, --mode, ...)');
    const file = saveMcpConfig(next, process.env);
    printJson({ status: 'success', config_file: file, config: maskConfig(next) });
    return;
  }
  throw new WpsValidationError(`unknown config subcommand "${sub}" (expected path, get, set)`);
}

function cmdTools(argv: string[]): void {
  const { flags } = parseArgs(argv, ['all-operations', 'json', 'help']);
  if (flags.help) { console.log(HELP); return; }
  const domains = str(flags, 'domains')?.split(',').map((s) => s.trim()).filter(Boolean);
  const entries = collectToolEntries({ domains, allOperations: flags['all-operations'] === true });
  if (flags.json === true) printJson(entries.map((e) => e.tool));
  else for (const entry of entries) console.log(entry.tool.name);
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const first = argv[0];
  if (!first || first === '--help' || first === '-h' || first === 'help') { console.log(HELP); return; }
  if (first === '--version' || first === '-v' || first === 'version') { console.log(`wps-mcp ${VERSION}`); return; }
  const rest = argv.slice(1);
  switch (first) {
    case 'serve': await cmdServe(rest); break;
    case 'login': await cmdLogin(rest); break;
    case 'logout': await cmdLogout(); break;
    case 'status': await cmdStatus(); break;
    case 'config': await cmdConfig(rest); break;
    case 'tools': cmdTools(rest); break;
    default: throw new WpsValidationError(`unknown command "${first}" (run wps-mcp --help)`);
  }
}

main().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  console.error(`wps-mcp: ${message}`);
  process.exitCode = 1;
});
