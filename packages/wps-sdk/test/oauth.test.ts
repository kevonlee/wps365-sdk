import { describe, expect, it } from 'vitest';
import {
  MemoryTokenStore,
  WpsClient,
  WpsOAuth,
  WpsAuthError,
  WpsApiError,
  deriveDeviceAuthUrl,
  normalizeScopes,
  parseDurationMs,
} from '../dist/index.js';
import { jsonResponse, makeFetch } from './helpers.js';

describe('config helpers', () => {
  it('derives the device endpoint from the auth URL like wps365-cli', () => {
    expect(deriveDeviceAuthUrl('https://openapi.wps.cn/oauth2/auth')).toBe('https://openapi.wps.cn/oauth2/device/authorize');
    expect(deriveDeviceAuthUrl('http://127.0.0.1:8799/oauth2/auth/')).toBe('http://127.0.0.1:8799/oauth2/device/authorize');
    expect(deriveDeviceAuthUrl('http://127.0.0.1:8799/custom')).toBe('http://127.0.0.1:8799/custom/oauth2/device/authorize');
  });

  it('normalizes scopes: split, trim, dedupe, sort, join with spaces', () => {
    expect(normalizeScopes('kso.drive.read, kso.calendar.readwrite,kso.drive.read')).toBe('kso.calendar.readwrite kso.drive.read');
    expect(normalizeScopes([' b ', 'a', 'b'])).toBe('a b');
    expect(normalizeScopes('')).toBeUndefined();
  });

  it('parses human durations', () => {
    expect(parseDurationMs('30s')).toBe(30_000);
    expect(parseDurationMs('2m')).toBe(120_000);
    expect(parseDurationMs('2min')).toBe(120_000);
    expect(parseDurationMs('0')).toBeUndefined();
    expect(parseDurationMs('none')).toBeUndefined();
  });
});

describe('OAuth manager', () => {
  it('exchanges client_credentials and sends Bearer tokens', async () => {
    const tokenCalls: string[] = [];
    const { fetch, requests } = makeFetch((req) => {
      if (req.url.endsWith('/oauth2/token')) {
        tokenCalls.push(req.body);
        return jsonResponse({ access_token: 'app_tok', token_type: 'Bearer', expires_in: 7200 });
      }
      return jsonResponse({ code: 0, data: { items: [] } });
    });
    const client = new WpsClient({
      apiBase: 'http://mock.local',
      clientId: 'cid',
      clientSecret: 'csec',
      mode: 'app',
      fetch,
    });
    await client.api.getCalendars({ query: { page_size: 5 } });
    await client.api.getCalendars();
    expect(tokenCalls).toHaveLength(1);
    expect(tokenCalls[0]).toBe('grant_type=client_credentials&client_id=cid&client_secret=csec');
    expect(requests[0]!.url).toBe('http://mock.local/oauth2/token');
    expect(requests[1]!.url).toBe('http://mock.local/v7/calendars?page_size=5');
    expect(requests[1]!.headers.authorization).toBe('Bearer app_tok');
    expect(requests[2]!.url).toBe('http://mock.local/v7/calendars');
    expect(requests[2]!.headers['user-agent']).toBe('wps365-sdk/0.1.0');
  });

  it('honors WPS365_ACCESS_TOKEN and skips token endpoints', async () => {
    const { fetch, requests } = makeFetch(() => jsonResponse({ code: 0 }));
    const client = new WpsClient({ apiBase: 'http://mock.local', env: { WPS365_ACCESS_TOKEN: 'envtok' }, fetch });
    await client.request({ method: 'GET', path: '/v7/calendars' });
    expect(requests).toHaveLength(1);
    expect(requests[0]!.headers.authorization).toBe('Bearer envtok');
    const status = await client.authStatus();
    expect(status.envAccessToken).toBe(true);
  });

  it('refreshes an expired delegated token and preserves refresh_token', async () => {
    let now = 1_000_000;
    const store = new MemoryTokenStore();
    await store.set('delegated', {
      accessToken: 'old',
      refreshToken: 'ref_1',
      expiresAt: now + 1000,
    });
    const bodies: string[] = [];
    const { fetch, requests } = makeFetch((req) => {
      if (req.url.endsWith('/oauth2/token')) {
        bodies.push(req.body);
        return jsonResponse({ access_token: 'new_tok', token_type: 'Bearer', expires_in: 7200 });
      }
      return jsonResponse({ code: 0, ok: true });
    });
    const oauth = new WpsOAuth({
      apiBase: 'http://mock.local',
      clientId: 'cid',
      clientSecret: 'csec',
      store,
      fetch,
      now: () => now,
      mode: 'delegated',
    });
    const client = new WpsClient({ oauth, fetch });
    await client.request({ method: 'GET', path: '/v7/calendars' });
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toContain('grant_type=refresh_token');
    expect(bodies[0]).toContain('refresh_token=ref_1');
    expect(bodies[0]).toContain('client_id=cid');
    expect(bodies[0]).toContain('client_secret=csec');
    expect(requests[1]!.headers.authorization).toBe('Bearer new_tok');
    const stored = await store.get('delegated');
    expect(stored?.accessToken).toBe('new_tok');
    expect(stored?.refreshToken).toBe('ref_1');
    expect(stored?.expiresAt).toBe(now + 7200 * 1000);
  });

  it('falls back to app identity in auto mode when no delegated token exists', async () => {
    const { fetch, requests } = makeFetch((req) => {
      if (req.url.endsWith('/oauth2/token')) return jsonResponse({ access_token: 'app_tok', expires_in: 100 });
      return jsonResponse({ code: 0 });
    });
    const client = new WpsClient({
      apiBase: 'http://mock.local', clientId: 'cid', clientSecret: 'csec', fetch, env: {},
    });
    const res = await client.request({ method: 'GET', path: '/v7/users' });
    expect(res).toEqual({ code: 0 });
    expect(requests.some((r) => r.url.endsWith('/oauth2/token'))).toBe(true);
    expect(requests.at(-1)!.headers.authorization).toBe('Bearer app_tok');
  });

  it('fails with a hint when no credentials exist', async () => {
    const { fetch } = makeFetch(() => jsonResponse({ code: 0 }));
    const client = new WpsClient({ apiBase: 'http://mock.local', fetch, env: {} });
    await expect(client.request({ method: 'GET', path: '/v7/users' })).rejects.toBeInstanceOf(WpsAuthError);
  });

  it('runs the full device flow with scope normalization, pending/slow_down and persistence', async () => {
    const forms: Array<{ url: string; body: string }> = [];
    let tokenCalls = 0;
    const { fetch } = makeFetch((req) => {
      forms.push({ url: req.url, body: req.body });
      if (req.url.endsWith('/oauth2/device/authorize')) {
        return jsonResponse({
          device_code: 'dev_123', user_code: 'ABCD',
          verification_uri: 'http://mock.local/verify',
          verification_uri_complete: 'http://mock.local/verify?user_code=ABCD',
          expires_in: 600, interval: 1,
        });
      }
      tokenCalls++;
      if (tokenCalls === 1) return jsonResponse({ error: 'authorization_pending' }, 400);
      if (tokenCalls === 2) return jsonResponse({ error: 'slow_down' }, 400);
      return jsonResponse({ access_token: 'deleg_tok', refresh_token: 'ref_9', expires_in: 7200, scope: 'kso.drive.read' });
    });
    const store = new MemoryTokenStore();
    const oauth = new WpsOAuth({
      apiBase: 'http://mock.local',
      authUrl: 'http://mock.local/oauth2/auth',
      clientId: 'cid', clientSecret: 'csec', store, fetch, pollIntervalMs: 1, slowDownIncrementMs: 1,
    });
    let promptSeen: unknown;
    const token = await oauth.loginWithDevice({
      scopes: 'kso.drive.read, kso.calendar.readwrite,kso.drive.read',
      onPrompt: (info) => { promptSeen = info; },
    });
    expect(promptSeen).toMatchObject({ deviceCode: 'dev_123', userCode: 'ABCD' });
    expect(token.accessToken).toBe('deleg_tok');
    expect((await store.get('delegated'))?.refreshToken).toBe('ref_9');
    expect(forms[0]!.url).toBe('http://mock.local/oauth2/device/authorize');
    expect(forms[0]!.body).toBe('client_id=cid&scope=kso.calendar.readwrite+kso.drive.read');
    const pollBodies = forms.slice(1).map((f) => f.body);
    expect(pollBodies).toHaveLength(3);
    for (const b of pollBodies) {
      expect(b).toContain('grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Adevice_code');
      expect(b).toContain('device_code=dev_123');
      expect(b).toContain('client_id=cid');
      expect(b).toContain('client_secret=csec');
    }
  });

  it('builds an authorization URL and exchanges the code', async () => {
    const { fetch, requests } = makeFetch((req) => {
      if (req.url.endsWith('/oauth2/token')) return jsonResponse({ access_token: 'code_tok', expires_in: 100 });
      return jsonResponse({ code: 0 });
    });
    const oauth = new WpsOAuth({ apiBase: 'http://mock.local', clientId: 'cid', clientSecret: 'csec', fetch, env: {} });
    const { url, state } = oauth.buildAuthorizationUrl({ scopes: 'b,a', redirectUri: 'http://localhost:18365/callback' });
    expect(state).toMatch(/^[0-9a-f]{32}$/);
    expect(url).toContain('http://mock.local/oauth2/auth?');
    expect(url).toContain('response_type=code');
    expect(url).toContain('client_id=cid');
    expect(url).toContain('scope=a+b');
    expect(url).toContain('state=' + state);
    const token = await oauth.exchangeAuthorizationCode({ code: 'the-code' });
    expect(token.accessToken).toBe('code_tok');
    expect(requests[0]!.body).toContain('grant_type=authorization_code');
    expect(requests[0]!.body).toContain('code=the-code');
    expect(requests[0]!.body).toContain('redirect_uri=http%3A%2F%2Flocalhost%3A18365%2Fcallback');
  });

  it('surfaces API errors with status, code and msg', async () => {
    const { fetch } = makeFetch(() => jsonResponse({ code: 40100001, msg: 'token invalid' }, 401));
    const client = new WpsClient({ apiBase: 'http://mock.local', env: { WPS365_ACCESS_TOKEN: 'x' }, fetch });
    const err = await client.request({ method: 'GET', path: '/v7/calendars' }).catch((e) => e);
    expect(err).toBeInstanceOf(WpsApiError);
    expect(err.status).toBe(401);
    expect(err.code).toBe(40100001);
    expect(err.msg).toBe('token invalid');
    expect(err.message).toContain('api request failed with status 401');
  });
});
