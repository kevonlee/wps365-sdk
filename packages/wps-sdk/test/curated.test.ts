import { describe, expect, it } from 'vitest';
import {
  CURATED_COMMANDS,
  WpsClient,
  WpsValidationError,
  applyTransform,
  buildCuratedRequest,
  getCuratedCommand,
  parseJsonPath,
  setJsonPath,
} from '../dist/index.js';
import { jsonResponse, makeFetch } from './helpers.js';

const baseEnv = { WPS365_ACCESS_TOKEN: 'tok' };

function clientWithMock() {
  const mock = makeFetch((req) => {
    if (req.url.includes('/oauth2/token')) return jsonResponse({ access_token: 'app_tok', expires_in: 7200 });
    return jsonResponse({ code: 0, data: {} });
  });
  const client = new WpsClient({ apiBase: 'http://mock.local', env: baseEnv, fetch: mock.fetch });
  return { client, ...mock };
}

describe('curated catalog', () => {
  it('contains the 120 CLI commands', () => {
    expect(CURATED_COMMANDS).toHaveLength(120);
  });

  it('maps calendar.event.create exactly like wps365-cli', () => {
    const def = getCuratedCommand('calendar.event.create');
    const req = buildCuratedRequest(def, {
      'calendar-id': 'primary',
      name: 't',
      start: '2026-01-01T10:00:00+08:00',
      end: '2026-01-01T11:00:00+08:00',
      reminders: '30,10',
    });
    expect(req.method).toBe('POST');
    expect(req.path).toBe('/v7/calendars/primary/events/create');
    expect(req.body).toEqual({
      summary: 't',
      start_time: { datetime: '2026-01-01T10:00:00+08:00' },
      end_time: { datetime: '2026-01-01T11:00:00+08:00' },
      reminders: [{ minutes: 30 }, { minutes: 10 }],
    });
  });

  it('maps im.message.send body defaults, bindings and headers', () => {
    const req = buildCuratedRequest(getCuratedCommand('im.message.send'), { to: 'u1,u2', text: 'hello' });
    expect(req.method).toBe('POST');
    expect(req.path).toBe('/v7/messages/batch_create');
    expect(req.body).toEqual({
      type: 'text',
      receivers: [{ type: 'user', receiver_ids: ['u1', 'u2'] }],
      content: { text: { type: 'plain', content: 'hello' } },
    });
    expect(req.headers).toEqual({ 'X-Kso-Id-Type': 'internal' });
  });

  it('maps split_csv | wrap bindings', () => {
    const req = buildCuratedRequest(getCuratedCommand('im.chat-member.add'), { 'chat-id': 'chat_1', 'user-ids': 'u1,u2' });
    expect(req.path).toBe('/v7/chats/chat_1/members/batch_create');
    expect(req.body).toEqual({
      account_id_list: [{ id: 'u1', type: 'user' }, { id: 'u2', type: 'user' }],
    });
  });

  it('applies all flag defaults, including false and empty strings', () => {
    const req = buildCuratedRequest(getCuratedCommand('airpage.export.create'), { 'file-id': 'f_001' });
    expect(req.path).toBe('/v7/airpage/f_001/export_to_docx');
    expect(req.body).toEqual({ ai_check: false, attrs: '', version: '' });
  });

  it('selects dispatch routes and replaces/drops the base body', () => {
    const jsonReq = buildCuratedRequest(getCuratedCommand('airpage.export.create'), { 'file-id': 'f_001', format: 'json' });
    expect(jsonReq.path).toBe('/v7/airpage/f_001/export_to_json');
    expect(jsonReq.hasBody).toBe(false);
    expect(jsonReq.body).toBeUndefined();
    const pdfReq = buildCuratedRequest(getCuratedCommand('airpage.export.create'), { 'file-id': 'f_001', format: 'pdf' });
    expect(pdfReq.path).toBe('/v7/airpage/f_001/export_to_pdf');

    const emailReq = buildCuratedRequest(getCuratedCommand('user.get'), { identifier: 'u1', type: 'email', status: 'active' });
    expect(emailReq.method).toBe('POST');
    expect(emailReq.path).toBe('/v7/users/by_emails');
    expect(emailReq.body).toEqual({ emails: ['u1'], status: ['active'] });
    expect(buildCuratedRequest(getCuratedCommand('user.get'), { identifier: 'u1' }).path).toBe('/v7/users/u1');
  });

  it('rejects missing required arguments and invalid dispatch values', () => {
    expect(() => buildCuratedRequest(getCuratedCommand('calendar.event.create'), { name: 'x' })).toThrow(WpsValidationError);
    expect(() => buildCuratedRequest(getCuratedCommand('calendar.event.create'), { name: 'x' })).toThrow(/calendar-id/);
    expect(() => buildCuratedRequest(getCuratedCommand('airpage.export.create'), { 'file-id': 'f', format: 'exe' })).toThrow(/expected one of/);
  });

  it('serializes query defaults, arrays and booleans like the CLI', async () => {
    const { client, requests } = clientWithMock();
    await client.curated.user.list({});
    expect(requests[0]!.url).toBe('http://mock.local/v7/users?page_size=10&status=active');
    await client.curated.user.list({ status: ['active', 'disabled'], 'with-dept': true });
    const last = requests.at(-1)!.url;
    expect(last).toBe('http://mock.local/v7/users?page_size=10&status=active&status=disabled&with_dept=true');
  });

  it('sends HTTP requests through the client for nested commands', async () => {
    const { client, requests } = clientWithMock();
    await client.curated.calendar.list({ 'page-size': 5 });
    expect(requests[0]!.url).toBe('http://mock.local/v7/calendars?page_size=5');
    await client.curated['calendar']['event-room'].list({ 'calendar-id': 'c1', 'event-id': 'e1' });
    expect(requests[1]!.url).toBe('http://mock.local/v7/calendars/c1/events/e1/meeting_rooms');
    await client.curated.im.message.send({ to: 'u1', text: 'hi' });
    expect(requests[2]!.headers['x-kso-id-type']).toBe('internal');
    const body = JSON.parse(requests[2]!.body);
    expect(body.content.text.content).toBe('hi');
  });
});

describe('transform engine', () => {
  it('supports auto-map over arrays after split_csv', () => {
    expect(applyTransform('30, 10', 'split_csv | to_int | wrap(minutes)')).toEqual([{ minutes: 30 }, { minutes: 10 }]);
    expect(applyTransform('u1,u2', 'split_csv | wrap(type=user, id)')).toEqual([{ type: 'user', id: 'u1' }, { type: 'user', id: 'u2' }]);
  });

  it('supports scalar transforms', () => {
    expect(applyTransform('true', 'to_bool')).toBe(true);
    expect(applyTransform('true', 'to_bool | negate')).toBe(false);
    expect(applyTransform('{"a":1}', 'parse_json')).toEqual({ a: 1 });
    expect(applyTransform(' 42 ', 'to_int')).toBe(42);
    expect(applyTransform('', 'split_csv')).toEqual([]);
    expect(applyTransform('a,, b ', 'split_csv')).toEqual(['a', 'b']);
  });

  it('throws on invalid values', () => {
    expect(() => applyTransform('abc', 'to_int')).toThrow(WpsValidationError);
    expect(() => applyTransform('maybe', 'to_bool')).toThrow(WpsValidationError);
    expect(() => applyTransform('{oops', 'parse_json')).toThrow(WpsValidationError);
  });

  it('parses and sets JSON paths with arrays', () => {
    expect(parseJsonPath('receivers[0].receiver_ids')).toEqual(['receivers', 0, 'receiver_ids']);
    const root: Record<string, unknown> = {};
    setJsonPath(root, 'receivers[0].type', 'user');
    setJsonPath(root, 'content.text.content', 'hi');
    expect(root).toEqual({ receivers: [{ type: 'user' }], content: { text: { content: 'hi' } } });
  });
});
