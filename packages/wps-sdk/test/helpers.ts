export interface RecordedRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string;
}

export interface MockFetch {
  fetch: typeof fetch;
  requests: RecordedRequest[];
}

/** Minimal fetch stub that records requests and delegates responses to `handler`. */
export function makeFetch(handler: (req: RecordedRequest) => Response | Promise<Response>): MockFetch {
  const requests: RecordedRequest[] = [];
  const fetchFn = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const headers: Record<string, string> = {};
    if (init?.headers) {
      const h = new Headers(init.headers as HeadersInit);
      h.forEach((value, key) => { headers[key.toLowerCase()] = value; });
    }
    const body = typeof init?.body === 'string' ? init.body : '';
    const req: RecordedRequest = { url, method: (init?.method ?? 'GET').toUpperCase(), headers, body };
    requests.push(req);
    return handler(req);
  };
  return { fetch: fetchFn as typeof fetch, requests };
}

export function jsonResponse(data: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}
