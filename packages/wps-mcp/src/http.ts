import crypto from 'node:crypto';
import http from 'node:http';
import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';

export interface HttpServerOptions {
  createServer: () => Server;
  host?: string;
  port?: number;
  path?: string;
  /** When set, requests must carry Authorization: Bearer <token>. */
  token?: string;
  corsOrigin?: string;
  /** Max request body bytes (default 8 MiB). */
  maxBodyBytes?: number;
}

export interface RunningHttpServer {
  server: http.Server;
  host: string;
  port: number;
  url: string;
  close(): Promise<void>;
}

const DEFAULT_MAX_BODY = 8 * 1024 * 1024;

function sendJson(res: http.ServerResponse, status: number, body: unknown, extraHeaders: Record<string, string> = {}): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(text), ...extraHeaders });
  res.end(text);
}

function readBody(req: http.IncomingMessage, maxBytes: number): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error(`request body exceeds ${maxBytes} bytes`));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      if (text.trim() === '') return resolve(undefined);
      try {
        resolve(JSON.parse(text));
      } catch (err) {
        reject(new Error(`invalid JSON body: ${(err as Error).message}`));
      }
    });
    req.on('error', reject);
  });
}

function checkBearer(header: string | string[] | undefined, token: string): boolean {
  const value = Array.isArray(header) ? header[0] : header;
  if (!value) return false;
  const m = /^Bearer\s+(.+)$/i.exec(value.trim());
  return !!m && m[1] === token;
}

interface McpSession {
  server: Server;
  transport: StreamableHTTPServerTransport;
}

function isInitializeRequest(body: unknown): boolean {
  const check = (msg: unknown): boolean => {
    if (!msg || typeof msg !== 'object') return false;
    const m = msg as Record<string, unknown>;
    return m.method === 'initialize';
  };
  if (Array.isArray(body)) return body.some(check);
  return check(body);
}

/**
 * Start a Streamable HTTP MCP endpoint with per-client sessions.
 * Each client initializes a session (Mcp-Session-Id header) and shares the same WPS client,
 * token store and tool catalog across concurrent sessions.
 */
export async function startHttpServer(options: HttpServerOptions): Promise<RunningHttpServer> {
  const host = options.host ?? '127.0.0.1';
  const port = options.port ?? 8765;
  const routePath = options.path ?? '/mcp';
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY;
  const sessions = new Map<string, McpSession>();
  const errorResponse = (code: number, message: string, id: unknown = null) => ({ jsonrpc: '2.0', error: { code, message }, id });

  const server = http.createServer(async (req, res) => {
    try {
      if (options.corsOrigin) {
        res.setHeader('Access-Control-Allow-Origin', options.corsOrigin);
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, Mcp-Session-Id, MCP-Protocol-Version');
        res.setHeader('Access-Control-Allow-Methods', 'POST, GET, DELETE, OPTIONS');
        res.setHeader('Access-Control-Expose-Headers', 'Mcp-Session-Id');
      }
      if (req.method === 'OPTIONS') {
        res.writeHead(204);
        res.end();
        return;
      }
      const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
      if (url.pathname !== routePath) {
        sendJson(res, 404, { error: 'not found', hint: `POST ${routePath}` });
        return;
      }
      if (options.token && !checkBearer(req.headers.authorization, options.token)) {
        sendJson(res, 401, { error: 'unauthorized', hint: 'Authorization: Bearer <token>' }, { 'WWW-Authenticate': 'Bearer' });
        return;
      }
      const rawSessionId = req.headers['mcp-session-id'];
      const sessionId = Array.isArray(rawSessionId) ? rawSessionId[0] : rawSessionId;

      if (req.method === 'POST') {
        let body: unknown;
        try {
          body = await readBody(req, maxBodyBytes);
        } catch (err) {
          sendJson(res, 400, errorResponse(-32700, (err as Error).message));
          return;
        }
        if (sessionId) {
          const existing = sessions.get(sessionId);
          if (!existing) {
            sendJson(res, 404, errorResponse(-32001, 'Session not found'));
            return;
          }
          await existing.transport.handleRequest(req, res, body);
          return;
        }
        if (!isInitializeRequest(body)) {
          sendJson(res, 400, errorResponse(-32000, 'Bad Request: No valid session ID provided'));
          return;
        }
        let assignedId: string | undefined;
        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => crypto.randomUUID(),
          enableJsonResponse: true,
          onsessioninitialized: (sid: string) => {
            assignedId = sid;
            sessions.set(sid, session);
          },
          onsessionclosed: (sid: string) => {
            sessions.delete(sid);
          },
        });
        const mcp = options.createServer();
        const session: McpSession = { server: mcp, transport };
        transport.onclose = () => {
          if (assignedId) sessions.delete(assignedId);
          void mcp.close().catch(() => {});
        };
        await mcp.connect(transport);
        await transport.handleRequest(req, res, body);
        return;
      }

      if (req.method === 'GET' || req.method === 'DELETE') {
        if (!sessionId) {
          sendJson(res, 400, errorResponse(-32000, 'Bad Request: No valid session ID provided'));
          return;
        }
        const existing = sessions.get(sessionId);
        if (!existing) {
          sendJson(res, 404, errorResponse(-32001, 'Session not found'));
          return;
        }
        await existing.transport.handleRequest(req, res);
        return;
      }

      sendJson(res, 405, errorResponse(-32000, 'Method not allowed.'), { Allow: 'POST, GET, DELETE, OPTIONS' });
    } catch (err) {
      if (!res.headersSent) {
        sendJson(res, 500, { jsonrpc: '2.0', error: { code: -32603, message: (err as Error).message }, id: null });
      } else {
        try { res.end(); } catch { /* ignore */ }
      }
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve();
    });
  });
  const address = server.address();
  const actualPort = address && typeof address === 'object' ? address.port : port;
  return {
    server,
    host,
    port: actualPort,
    url: `http://${host.includes(':') ? `[${host}]` : host}:${actualPort}${routePath}`,
    close: () => {
      for (const session of sessions.values()) {
        void session.transport.close().catch(() => {});
        void session.server.close().catch(() => {});
      }
      sessions.clear();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

export function randomHttpToken(): string {
  return crypto.randomBytes(24).toString('hex');
}
