import { mkdtempSync, existsSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { CURATED_COMMANDS, WpsClient } from '@wps365/sdk';
import { createWpsMcpServer, collectToolEntries } from '../dist/server.js';
import { startHttpServer } from '../dist/http.js';
import { startMockApi, type MockApi } from './helpers.js';

const pkgDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cliEntry = path.join(pkgDir, 'dist/cli.js');

let mock: MockApi;
beforeAll(async () => {
  mock = await startMockApi((req) => {
    if (req.url.startsWith('/oauth2/token')) {
      const body = new URLSearchParams(req.body);
      const grant = body.get('grant_type');
      if (grant === 'client_credentials') return { body: { access_token: 'app_tok', token_type: 'Bearer', expires_in: 7200 } };
      if (grant === 'urn:ietf:params:oauth:grant-type:device_code') return { body: { access_token: 'deleg_tok', refresh_token: 'ref_1', expires_in: 7200, scope: 'kso.calendar.readwrite' } };
      return { status: 400, body: { error: 'unsupported_grant_type' } };
    }
    if (req.url.startsWith('/oauth2/device/authorize')) {
      return { body: { device_code: 'dev_1', user_code: 'ABCD', verification_uri: 'http://verify.local', verification_uri_complete: 'http://verify.local?code=ABCD', expires_in: 600, interval: 1 } };
    }
    if (req.headers['x-force-error'] === '1') {
      return { status: 401, body: { code: 40100001, msg: 'token invalid' } };
    }
    if (req.url.startsWith('/v7/calendars') && req.method === 'GET') {
      return { body: { code: 0, data: { items: [{ id: 'c1', title: 'Primary' }], next_page_token: '' } } };
    }
    if (req.url.startsWith('/v7/calendars/primary/events/create')) {
      return { body: { code: 0, data: { id: 'ev1' } } };
    }
    return { body: { code: 0, data: { echo: { method: req.method, url: req.url, body: req.body } } } };
  });
});
afterAll(async () => { await mock.close(); });

function newWpsClient(extraEnv: Record<string, string> = {}) {
  return new WpsClient({
    apiBase: mock.url,
    env: { WPS365_ACCESS_TOKEN: 'tok', ...extraEnv },
  });
}

function parseContent(result: any): any {
  const text = result.content?.[0]?.text;
  expect(typeof text).toBe('string');
  return JSON.parse(text);
}

describe('tool catalog', () => {
  it('exposes the 120 curated commands plus 4 generic tools', () => {
    const entries = collectToolEntries();
    expect(entries).toHaveLength(124);
    const names = entries.map((e) => e.tool.name);
    expect(new Set(names).size).toBe(124);
    expect(names.slice(0, 5)).toEqual(['calendar_list', 'calendar_event_create', 'calendar_event_room_list', 'calendar_event_room_add', 'calendar_event_room_remove']);
    expect(names).toContain('wps_api_call');
    expect(names).toContain('wps_search_operations');
    expect(names).toContain('wps_describe_operation');
    expect(names).toContain('wps_auth_status');
    // every curated command has a tool with a stable dotted→underscored name
    const curatedNames = new Set(CURATED_COMMANDS.map((c) => c.id.replace(/[^A-Za-z0-9]+/g, '_')));
    for (const n of curatedNames) expect(names).toContain(n);
  });

  it('matches wps365-cli curated tool schemas (names, properties, required, token_type)', () => {
    const entries = collectToolEntries();
    const byName = new Map(entries.map((e) => [e.tool.name, e.tool]));
    const create = byName.get('calendar_event_create')!;
    expect(create.description).toContain('等价 CLI：wps365-cli calendar event create <calendar-id> --start ... --end ...');
    const schema = create.inputSchema as any;
    expect(schema.additionalProperties).toBe(false);
    expect(schema.required).toEqual(['calendar-id', 'start', 'end']);
    expect(schema.properties['calendar-id'].description).toContain('(必填)');
    expect(schema.properties['token_type'].enum).toEqual(['delegated', 'app']);

    const respond = byName.get('calendar_event_respond')!;
    expect((respond.inputSchema as any).required).toContain('mod-type');

    const list = byName.get('calendar_list')!;
    expect((list.inputSchema as any).properties['page-size']).toMatchObject({ type: 'integer', default: 20 });
    const userList = byName.get('user_list')!;
    expect((userList.inputSchema as any).properties.status).toMatchObject({ type: 'array', default: ['active'], items: { type: 'string' } });
    const get = byName.get('user_get')!;
    expect((get.inputSchema as any).properties.type.description).toContain('可选值: id, email, phone, external-id');
    expect((get.inputSchema as any).required).toEqual(['identifier']);
  });

  it('filters curated tools by domain and can expose all 835 operations', () => {
    const calendarCommandCount = CURATED_COMMANDS.filter((c) => c.command.startsWith('calendar ')).length;
    expect(calendarCommandCount).toBeGreaterThan(20);
    expect(collectToolEntries({ domains: ['calendar'] }).filter((e) => e.kind === 'curated')).toHaveLength(calendarCommandCount);
    const all = collectToolEntries({ allOperations: true });
    expect(all).toHaveLength(124 + 835);
    expect(new Set(all.map((e) => e.tool.name)).size).toBe(all.length);
    const opTool = all.find((e) => e.kind === 'operation' && e.meta.name === 'getCalendars')!;
    expect(opTool.tool.name).toBe('wps_getCalendars');
    expect((opTool.tool.inputSchema as any).properties.query).toBeTruthy();
  });
});

describe('MCP server over in-memory transport', () => {
  it('lists tools, calls curated/generic tools and surfaces errors', async () => {
    const wps = newWpsClient();
    const server = createWpsMcpServer({ client: wps });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const mcp = new Client({ name: 'test-client', version: '1.0.0' });
    await mcp.connect(clientTransport);

    const { tools } = await mcp.listTools();
    expect(tools).toHaveLength(124);
    expect(tools.map((t) => t.name)).toContain('calendar_event_create');
    expect(tools.map((t) => t.name)).toContain('wps_api_call');

    const listResult = await mcp.callTool({ name: 'calendar_list', arguments: {} });
    expect(parseContent(listResult)).toEqual({ code: 0, data: { items: [{ id: 'c1', title: 'Primary' }], next_page_token: '' } });
    const lastGet = [...mock.requests].reverse().find((r) => r.method === 'GET' && r.url.startsWith('/v7/calendars'))!;
    expect(lastGet.url).toBe('/v7/calendars?page_size=20');
    expect(lastGet.headers.authorization).toBe('Bearer tok');

    const createResult = await mcp.callTool({
      name: 'calendar_event_create',
      arguments: {
        'calendar-id': 'primary', name: 't',
        start: '2026-01-01T10:00:00+08:00', end: '2026-01-01T11:00:00+08:00', reminders: '30,10',
      },
    });
    expect(parseContent(createResult)).toEqual({ code: 0, data: { id: 'ev1' } });
    const createReq = [...mock.requests].reverse().find((r) => r.url === '/v7/calendars/primary/events/create')!;
    expect(JSON.parse(createReq.body)).toEqual({
      summary: 't',
      start_time: { datetime: '2026-01-01T10:00:00+08:00' },
      end_time: { datetime: '2026-01-01T11:00:00+08:00' },
      reminders: [{ minutes: 30 }, { minutes: 10 }],
    });

    const search = parseContent(await mcp.callTool({ name: 'wps_search_operations', arguments: { query: 'postCalendarsByCalendarIdEventsCreate', limit: 5 } }));
    expect(search.items.map((o: any) => o.name)).toEqual(['postCalendarsByCalendarIdEventsCreate']);

    const desc = parseContent(await mcp.callTool({ name: 'wps_describe_operation', arguments: { name: 'getCalendars' } }));
    expect(desc.operation.path).toBe('/v7/calendars');
    expect(desc.response.name).toBe('list_calendars_resp_body');
    expect(desc.response.definitions.list_calendars_resp_body).toBeTruthy();

    const apiResult = parseContent(await mcp.callTool({ name: 'wps_api_call', arguments: { method: 'POST', path: '/v7/users/by_emails', body: { emails: ['a@b.c'] } } }));
    expect(apiResult.data.echo.body).toContain('a@b.c');

    const auth = parseContent(await mcp.callTool({ name: 'wps_auth_status', arguments: {} }));
    expect(auth.envAccessToken).toBe(true);

    const errResult = await mcp.callTool({ name: 'wps_api_call', arguments: { method: 'GET', path: '/v7/calendars', headers: { 'x-force-error': '1' } } });
    expect(errResult.isError).toBe(true);
    expect((errResult.content as any)[0].text).toContain('api request failed with status 401');
    expect((errResult.content as any)[0].text).toContain('token invalid');

    await expect(mcp.callTool({ name: 'nope', arguments: {} })).rejects.toThrow(/tool 'nope' not found/);

    await mcp.close();
    await server.close();
  });

  it('enforces domain filtering on exposed tools', async () => {
    const wps = newWpsClient();
    const server = createWpsMcpServer({ client: wps, domains: ['calendar'] });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const mcp = new Client({ name: 'test-client', version: '1.0.0' });
    await mcp.connect(clientTransport);
    const { tools } = await mcp.listTools();
    expect(tools.every((t) => t.name.startsWith('calendar_') || t.name.startsWith('wps_'))).toBe(true);
    expect(tools.some((t) => t.name === 'im_message_send')).toBe(false);
    await mcp.close();
    await server.close();
  });
});

describe('Streamable HTTP transport', () => {
  it('requires the bearer token, negotiates a session and serves tools', async () => {
    const wps = newWpsClient();
    const http = await startHttpServer({ createServer: () => createWpsMcpServer({ client: wps }), host: '127.0.0.1', port: 0, token: 'secret-token' });
    try {
      const initBody = {
        jsonrpc: '2.0', id: 1, method: 'initialize',
        params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } },
      };
      const headers = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };
      const unauth = await fetch(http.url, { method: 'POST', headers, body: JSON.stringify(initBody) });
      expect(unauth.status).toBe(401);

      const authHeaders = { ...headers, Authorization: 'Bearer secret-token' };
      const initRes = await fetch(http.url, { method: 'POST', headers: authHeaders, body: JSON.stringify(initBody) });
      expect(initRes.status).toBe(200);
      const initJson = await initRes.json() as any;
      expect(initJson.result.serverInfo.name).toBe('wps365');
      const sessionId = initRes.headers.get('mcp-session-id');
      expect(sessionId).toBeTruthy();
      const sessionHeaders = { ...authHeaders, 'Mcp-Session-Id': sessionId! };

      const notif = await fetch(http.url, { method: 'POST', headers: sessionHeaders, body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) });
      expect(notif.status).toBeLessThan(300);

      const listRes = await fetch(http.url, { method: 'POST', headers: sessionHeaders, body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }) });
      const listJson = await listRes.json() as any;
      expect(listJson.result.tools).toHaveLength(124);

      const callRes = await fetch(http.url, { method: 'POST', headers: sessionHeaders, body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'calendar_list', arguments: {} } }) });
      const callJson = await callRes.json() as any;
      expect(JSON.parse(callJson.result.content[0].text)).toEqual({ code: 0, data: { items: [{ id: 'c1', title: 'Primary' }], next_page_token: '' } });

      const badSession = await fetch(http.url, { method: 'POST', headers: { ...authHeaders, 'Mcp-Session-Id': 'does-not-exist' }, body: JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/list' }) });
      expect(badSession.status).toBe(404);

      const noSession = await fetch(http.url, { method: 'POST', headers: authHeaders, body: JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'tools/list' }) });
      expect(noSession.status).toBe(400);
    } finally {
      await http.close();
    }
  });
});

describe('CLI end-to-end', () => {
  it('login --device stores the delegated token and status reports it', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'wps-mcp-login-'));
    const env = {
      ...process.env,
      WPS_MCP_CONFIG_DIR: dir,
      WPS365_API_BASE: mock.url,
      WPS365_AUTH_URL: `${mock.url}/oauth2/auth`,
      WPS365_TOKEN_URL: `${mock.url}/oauth2/token`,
      WPS365_DEVICE_AUTH_URL: `${mock.url}/oauth2/device/authorize`,
      WPS365_CLIENT_ID: 'cid',
      WPS365_CLIENT_SECRET: 'csec',
      WPS365_KEYRING_BACKEND: 'file',
    } as Record<string, string>;
    const { execFile } = await import('node:child_process');
    const { promisify } = await import('node:util');
    const run = promisify(execFile);
    const login = await run(process.execPath, [cliEntry, 'login', '--device', '--no-browser', '--scopes', 'kso.calendar.readwrite'], { env, encoding: 'utf8', timeout: 20_000 });
    const out = JSON.parse(login.stdout);
    expect(out.status).toBe('success');
    expect(out.mode).toBe('delegated');
    expect(out.granted_scopes).toBe('kso.calendar.readwrite');
    expect(existsSync(path.join(dir, 'tokens.json'))).toBe(true);
    const stored = JSON.parse(readFileSync(path.join(dir, 'tokens.json'), 'utf8'));
    expect(stored.delegated.accessToken).toBe('deleg_tok');
    expect(stored.delegated.refreshToken).toBe('ref_1');

    const status = await run(process.execPath, [cliEntry, 'status'], { env: { ...env, WPS365_CLIENT_ID: '', WPS365_CLIENT_SECRET: '' }, encoding: 'utf8', timeout: 10_000 });
    const statusJson = JSON.parse(status.stdout);
    expect(statusJson.delegated.available).toBe(true);
    expect(statusJson.delegated.hasRefresh).toBe(true);
  });

  it('serve over stdio exposes tools and proxies calls to the API', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'wps-mcp-stdio-'));
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [cliEntry, 'serve'],
      cwd: pkgDir,
      env: {
        ...process.env,
        WPS_MCP_CONFIG_DIR: dir,
        WPS365_API_BASE: mock.url,
        WPS365_TOKEN_URL: `${mock.url}/oauth2/token`,
        WPS365_ACCESS_TOKEN: 'tok',
      } as Record<string, string>,
      stderr: 'pipe',
    });
    const mcp = new Client({ name: 'stdio-test', version: '1.0.0' });
    await mcp.connect(transport);
    const { tools } = await mcp.listTools();
    expect(tools).toHaveLength(124);
    const res = await mcp.callTool({ name: 'calendar_list', arguments: { 'page-size': 1 } });
    expect(parseContent(res)).toEqual({ code: 0, data: { items: [{ id: 'c1', title: 'Primary' }], next_page_token: '' } });
    await mcp.close();
  });

  it('config set persists settings with secrets masked on get', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'wps-mcp-config-'));
    const env = { ...process.env, WPS_MCP_CONFIG_DIR: dir };
    const { spawnSync } = await import('node:child_process');
    const set = spawnSync(process.execPath, [cliEntry, 'config', 'set', '--client-id', 'cid', '--client-secret', 's3cret', '--api-base', 'http://example.local'], { env, encoding: 'utf8' });
    expect(set.status).toBe(0);
    const file = JSON.parse(readFileSync(path.join(dir, 'config.json'), 'utf8'));
    expect(file).toEqual({ clientId: 'cid', clientSecret: 's3cret', apiBase: 'http://example.local' });
    const get = spawnSync(process.execPath, [cliEntry, 'config', 'get'], { env, encoding: 'utf8' });
    const parsed = JSON.parse(get.stdout);
    expect(parsed.file.clientSecret).toBe('***');
    expect(parsed.file.clientId).toBe('cid');
  });
});
