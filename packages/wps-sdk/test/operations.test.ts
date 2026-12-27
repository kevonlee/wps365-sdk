import { describe, expect, it } from 'vitest';
import {
  OPERATIONS,
  WpsClient,
  WpsApiError,
  WpsValidationError,
  matchOperation,
  searchOperations,
} from '../dist/index.js';
import { jsonResponse, makeFetch } from './helpers.js';

function makeClient(handler: Parameters<typeof makeFetch>[0]) {
  const mock = makeFetch(handler);
  const client = new WpsClient({ apiBase: 'http://mock.local', env: { WPS365_ACCESS_TOKEN: 'tok' }, fetch: mock.fetch });
  return { client, ...mock };
}

describe('OpenAPI coverage', () => {
  it('exposes all 835 operations with unique names', () => {
    expect(OPERATIONS).toHaveLength(835);
    expect(new Set(OPERATIONS.map((o) => o.name)).size).toBe(835);
    expect(OPERATIONS.every((o) => ['GET', 'POST', 'DELETE'].includes(o.method))).toBe(true);
  });

  it('calls generated operations with typed path/query/headers/body', async () => {
    const { client, requests } = makeClient(() => jsonResponse({ code: 0, data: { items: [] } }));
    const res = await client.api.getCalendars({ query: { page_size: 5 } });
    expect(res).toEqual({ code: 0, data: { items: [] } });
    await client.api.postCalendarsByCalendarIdEventsCreate({
      path: { calendar_id: 'pri mary' },
      headers: { 'X-Kso-Id-Type': 'external' },
      body: { summary: 'x' },
    });
    expect(requests[0]!.url).toBe('http://mock.local/v7/calendars?page_size=5');
    expect(requests[1]!.url).toBe('http://mock.local/v7/calendars/pri%20mary/events/create');
    expect(requests[1]!.headers['x-kso-id-type']).toBe('external');
    expect(requests[1]!.headers['content-type']).toBe('application/json');
    expect(JSON.parse(requests[1]!.body)).toEqual({ summary: 'x' });
  });

  it('encodes query arrays, booleans and sorts keys', async () => {
    const { client, requests } = makeClient(() => jsonResponse({ code: 0 }));
    await client.request({
      method: 'GET',
      path: '/v7/calendars',
      query: { status: ['active', 'disabled'], page_size: 5, flag: true, skip: undefined },
    });
    expect(requests[0]!.url).toBe('http://mock.local/v7/calendars?flag=true&page_size=5&status=active&status=disabled');
  });

  it('matches concrete paths through apiCall and validates unknown paths', async () => {
    const { client, requests } = makeClient(() => jsonResponse({ code: 0 }));
    await client.apiCall({ method: 'POST', path: '/v7/users/by_emails', body: { emails: ['a@b.c'] } });
    expect(requests[0]!.url).toBe('http://mock.local/v7/users/by_emails');
    expect(JSON.parse(requests[0]!.body)).toEqual({ emails: ['a@b.c'] });
    await expect(client.apiCall({ method: 'GET', path: '/v7/does/not/exist' })).rejects.toBeInstanceOf(WpsValidationError);
    await expect(client.apiCall({ method: 'GET', path: '/v7/does/not/exist' })).rejects.toThrow(/no GET operation matched path/);
  });

  it('returns a ReadableStream for SSE operations', async () => {
    const sse = OPERATIONS.find((o) => o.streaming && o.path.startsWith('/v7/sse/'))!;
    const { client, requests } = makeClient(() => new Response('data: hello\n\n', { status: 200, headers: { 'Content-Type': 'text/event-stream' } }));
    const stream = await client.apiCall({ method: sse.method, path: sse.path, pathParams: Object.fromEntries(sse.pathParams.map((p) => [p.name, 'x1'])), body: {} });
    expect(stream).toBeInstanceOf(ReadableStream);
    const text = await new Response(stream).text();
    expect(text).toBe('data: hello\n\n');
    expect(requests[0]!.url).toContain('http://mock.local/v7/sse/');
  });

  it('supports responseType response/text and custom Authorization headers', async () => {
    const { client, requests } = makeClient(() => jsonResponse({ code: 0, data: 1 }));
    const res = await client.request({ method: 'GET', path: '/v7/calendars', headers: { Authorization: 'Bearer manual' } }, { responseType: 'response' });
    expect(res).toBeInstanceOf(Response);
    expect(requests[0]!.headers.authorization).toBe('Bearer manual');
    const text = await client.request({ method: 'GET', path: '/v7/calendars' }, { responseType: 'text' });
    expect(text).toBe('{"code":0,"data":1}');
  });

  it('matches templated and concrete paths', () => {
    expect(matchOperation('GET', '/v7/calendars')?.meta.name).toBe('getCalendars');
    const m = matchOperation('GET', '/v7/calendars/abc/events/ev1');
    expect(m?.meta.method).toBe('GET');
    expect(m?.pathParams).toEqual({ calendar_id: 'abc', event_id: 'ev1' });
    expect(matchOperation('GET', '/v7/unknown')).toBeUndefined();
  });

  it('searches and describes operations with schema definitions', () => {
    const result = searchOperations('calendars', { limit: 5 });
    expect(result.total).toBeGreaterThan(5);
    expect(result.items.some((o) => o.name === 'getCalendars')).toBe(true);
    expect(result.nextOffset).toBe(5);
    expect(searchOperations('events create', { method: 'POST' }).items.map((o) => o.name)).toContain('postCalendarsByCalendarIdEventsCreate');

    const { client } = makeClient(() => jsonResponse({ code: 0 }));
    const desc = client.describeOperation('postCalendarsByCalendarIdEventsCreate');
    expect(desc.operation.path).toBe('/v7/calendars/{calendar_id}/events/create');
    expect(desc.request?.name).toBe('create_event_req_body');
    expect(desc.request?.definitions).toHaveProperty('create_event_req_body');
    expect(desc.response?.name).toBe('create_event_resp_body');
    expect(desc.operation.delegatedScopes).toContain('kso.mcp_calendar.readwrite');
  });

  it('propagates non-JSON errors as WpsApiError with the raw body', async () => {
    const { client } = makeClient(() => new Response('gateway down', { status: 502, statusText: 'Bad Gateway' }));
    const err = await client.request({ method: 'GET', path: '/v7/calendars' }).catch((e) => e);
    expect(err).toBeInstanceOf(WpsApiError);
    expect(err.status).toBe(502);
    expect(err.message).toContain('gateway down');
  });
});
