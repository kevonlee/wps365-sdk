export class WpsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = new.target.name;
  }
}

export interface WpsApiErrorInit {
  status: number;
  statusText?: string;
  body?: unknown;
  code?: number | string;
  msg?: string;
  url?: string;
}

/** Non-2xx response from the WPS Open API. */
export class WpsApiError extends WpsError {
  readonly status: number;
  readonly statusText: string;
  readonly body: unknown;
  readonly code?: number | string;
  readonly msg?: string;
  readonly url?: string;
  constructor(message: string, init: WpsApiErrorInit) {
    super(message);
    this.status = init.status;
    this.statusText = init.statusText ?? '';
    this.body = init.body;
    this.code = init.code;
    this.msg = init.msg;
    this.url = init.url;
  }
}

export interface WpsAuthErrorInit {
  status?: number;
  code?: string;
  description?: string;
}

/** OAuth / token acquisition failure. */
export class WpsAuthError extends WpsError {
  readonly status?: number;
  readonly code?: string;
  readonly description?: string;
  constructor(message: string, init: WpsAuthErrorInit = {}) {
    super(message);
    this.status = init.status;
    this.code = init.code;
    this.description = init.description;
  }
}

/** Invalid arguments or an unknown operation before the request is sent. */
export class WpsValidationError extends WpsError {}
