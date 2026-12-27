import type { CuratedBody, CuratedCommand, CuratedFlag, CuratedRoute } from './generated/curated-catalog.js';
import { CURATED_BY_ID } from './generated/curated-catalog.js';
import { WpsValidationError } from './errors.js';
import type { TokenType } from './types.js';
import { jsonClone } from './util.js';

export type CuratedInput = Record<string, unknown>;

export interface CuratedRequest {
  commandId: string;
  method: string;
  path: string;
  query: Record<string, unknown>;
  headers: Record<string, string>;
  body?: unknown;
  hasBody: boolean;
  tokenType?: TokenType;
  requestSchema?: string;
  responseSchema?: string;
}

interface TransformStep {
  name: string;
  args: Array<{ key: string; value?: string }>;
}

const AUTO_MAP_OPS = new Set(['to_int', 'to_bool', 'negate', 'wrap', 'trim']);

/** Parse a transform pipeline such as `split_csv | to_int | wrap(minutes)`. */
export function parseTransform(spec: string): TransformStep[] {
  return spec
    .split('|')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((part) => {
      const m = /^([a-z_]+)(?:\((.*)\))?$/i.exec(part);
      if (!m) throw new WpsValidationError(`invalid transform step "${part}"`);
      const name = m[1]!.toLowerCase();
      const argStr = m[2];
      const args: Array<{ key: string; value?: string }> = [];
      if (argStr !== undefined && argStr.trim() !== '') {
        for (const raw of argStr.split(',')) {
          const token = raw.trim();
          if (!token) continue;
          const eq = token.indexOf('=');
          if (eq >= 0) args.push({ key: token.slice(0, eq).trim(), value: token.slice(eq + 1).trim() });
          else args.push({ key: token });
        }
      }
      return { name, args };
    });
}

function splitCsvString(value: unknown): string[] {
  const text = String(value).trim();
  if (text === '') return [];
  return text.split(',').map((s) => s.trim()).filter((s) => s !== '');
}

function opSplitCsv(value: unknown): unknown {
  if (Array.isArray(value)) return value.flatMap((v) => splitCsvString(v));
  return splitCsvString(value);
}

function opToInt(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.trunc(value);
  if (typeof value === 'boolean') return value ? 1 : 0;
  const text = String(value).trim();
  if (!/^[+-]?\d+$/.test(text)) throw new WpsValidationError(`transform to_int: invalid integer "${text}"`);
  return Number.parseInt(text, 10);
}

function opToBool(value: unknown): boolean {
  if (typeof value === 'boolean') return value;
  const text = String(value).trim();
  if (['1', 't', 'T', 'TRUE', 'true', 'True'].includes(text)) return true;
  if (['0', 'f', 'F', 'FALSE', 'false', 'False'].includes(text)) return false;
  throw new WpsValidationError(`transform to_bool: invalid boolean "${text}"`);
}

function opNegate(value: unknown): boolean {
  return !opToBool(value);
}

function opParseJson(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch (err) {
    throw new WpsValidationError(`transform parse_json: ${(err as Error).message}`);
  }
}

function opWrap(value: unknown, args: TransformStep['args']): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const arg of args) {
    out[arg.key] = arg.value !== undefined ? arg.value : value;
  }
  return out;
}

function applySingle(value: unknown, step: TransformStep): unknown {
  switch (step.name) {
    case 'split_csv': return opSplitCsv(value);
    case 'to_int': return opToInt(value);
    case 'to_bool': return opToBool(value);
    case 'negate': return opNegate(value);
    case 'parse_json': return opParseJson(value);
    case 'wrap': return opWrap(value, step.args);
    case 'trim': return String(value).trim();
    default: throw new WpsValidationError(`unknown transform "${step.name}"`);
  }
}

/** Apply a transform pipeline, mapping scalar ops over arrays like the CLI's auto-map. */
export function applyTransform(value: unknown, transform: string | TransformStep[]): unknown {
  const steps = typeof transform === 'string' ? parseTransform(transform) : transform;
  let current = value;
  for (const step of steps) {
    if (Array.isArray(current) && AUTO_MAP_OPS.has(step.name)) {
      current = current.map((item) => applySingle(item, step));
    } else {
      current = applySingle(current, step);
    }
  }
  return current;
}

/** Parse a body JSON path such as `receivers[0].receiver_ids`. */
export function parseJsonPath(path: string): Array<string | number> {
  const tokens: Array<string | number> = [];
  let i = 0;
  while (i < path.length) {
    const ch = path[i]!;
    if (ch === '.') { i++; continue; }
    if (ch === '[') {
      const end = path.indexOf(']', i);
      if (end < 0) throw new WpsValidationError(`invalid JSON path "${path}": missing ']'`);
      const raw = path.slice(i + 1, end).trim();
      if (!/^\d+$/.test(raw)) throw new WpsValidationError(`invalid JSON path "${path}": bad index "${raw}"`);
      tokens.push(Number.parseInt(raw, 10));
      i = end + 1;
      continue;
    }
    let j = i;
    while (j < path.length && path[j] !== '.' && path[j] !== '[') j++;
    const key = path.slice(i, j);
    if (!key) throw new WpsValidationError(`invalid JSON path "${path}": empty segment`);
    tokens.push(key);
    i = j;
  }
  if (tokens.length === 0) throw new WpsValidationError(`invalid JSON path "${path}": empty path`);
  return tokens;
}

export function setJsonPath(root: Record<string, unknown> | unknown[], path: string, value: unknown): void {
  const tokens = parseJsonPath(path);
  let current: any = root;
  for (let i = 0; i < tokens.length - 1; i++) {
    const token = tokens[i]!;
    const next = tokens[i + 1]!;
    let child = current[token as any];
    if (child === undefined || child === null || typeof child !== 'object') {
      child = typeof next === 'number' ? [] : {};
      current[token as any] = child;
    }
    current = child;
  }
  const last = tokens[tokens.length - 1]!;
  if (typeof last === 'number') {
    if (!Array.isArray(current)) throw new WpsValidationError(`JSON path "${path}" expected an array`);
    current[last] = value;
  } else {
    if (Array.isArray(current)) throw new WpsValidationError(`JSON path "${path}" expected an object`);
    current[last] = value;
  }
}

function toParamName(to: string | undefined, root: 'path' | 'query'): string | undefined {
  if (!to) return undefined;
  return to.startsWith(root + '.') ? to.slice(root.length + 1) : undefined;
}

function selectRoute(cmd: CuratedCommand, input: CuratedInput, flagValues: Record<string, unknown>): CuratedRoute | undefined {
  const dispatch = cmd.dispatch;
  if (!dispatch) return undefined;
  const raw = input[dispatch.flag] !== undefined ? input[dispatch.flag] : flagValues[dispatch.flag] !== undefined ? flagValues[dispatch.flag] : dispatch.default;
  if (raw === undefined) {
    throw new WpsValidationError(`missing --${dispatch.flag} for ${cmd.id}; expected one of ${dispatch.routes.map((r) => r.when).join(', ')}`);
  }
  const when = String(raw);
  const route = dispatch.routes.find((r) => r.when === when);
  if (route) return route;
  // The default value uses the base command; only non-default unknown values are errors.
  if (dispatch.default !== undefined && when === String(dispatch.default)) return undefined;
  throw new WpsValidationError(`invalid --${dispatch.flag} "${when}" for ${cmd.id}; expected one of ${dispatch.routes.map((r) => r.when).join(', ')}`);
}

/**
 * Map a curated command input to an HTTP request using the same rules as wps365-cli:
 * defaults, required validation, path/query/header mapping, body defaults + bindings + transform
 * pipelines, and dispatch routes.
 */
export function buildCuratedRequest(cmd: CuratedCommand, input: CuratedInput = {}): CuratedRequest {
  const values: CuratedInput = input && typeof input === 'object' ? input : {};
  const missing: string[] = [];

  const argValues: Record<string, unknown> = {};
  for (const arg of cmd.args ?? []) {
    const v = values[arg.name];
    if (v === undefined || v === null) {
      if (arg.required) missing.push(arg.name);
      continue;
    }
    argValues[arg.name] = v;
  }

  const flagValues: Record<string, unknown> = {};
  for (const flag of cmd.flags ?? []) {
    let v = values[flag.name];
    if (v === undefined) {
      if (flag.default !== undefined) v = jsonClone(flag.default);
      else if (flag.required) missing.push(flag.name);
    }
    if (v !== undefined && v !== null) flagValues[flag.name] = normalizeFlagValue(flag, v);
  }

  if (missing.length) {
    throw new WpsValidationError(`missing required argument(s) for ${cmd.id}: ${missing.join(', ')}`);
  }

  let method = cmd.method.toUpperCase();
  let pathTemplate = cmd.path;
  let bodyDef: CuratedBody | undefined = cmd.body;
  let requestSchema = cmd.request_schema_ref;
  let responseSchema = cmd.response_schema_ref;

  const route = selectRoute(cmd, values, flagValues);
  if (route) {
    method = route.method.toUpperCase();
    pathTemplate = route.path;
    bodyDef = route.body; // a route replaces the base body (including with none)
    requestSchema = route.request_schema_ref;
    responseSchema = route.response_schema_ref;
  }

  const pathValues: Record<string, unknown> = {};
  for (const arg of cmd.args ?? []) {
    const name = toParamName(arg.to, 'path');
    if (name && argValues[arg.name] !== undefined) pathValues[name] = argValues[arg.name];
  }
  for (const flag of cmd.flags ?? []) {
    const name = toParamName(flag.to, 'path');
    if (name && flagValues[flag.name] !== undefined) pathValues[name] = flagValues[flag.name];
  }
  const missingPath: string[] = [];
  const path = pathTemplate.replace(/\{([^}]+)\}/g, (_all, key: string) => {
    const v = pathValues[key];
    if (v === undefined || v === null) {
      missingPath.push(key);
      return '';
    }
    return encodeURIComponent(String(v));
  });
  if (missingPath.length) {
    throw new WpsValidationError(`missing path parameter(s) for ${cmd.id}: ${missingPath.join(', ')}`);
  }

  const query: Record<string, unknown> = {};
  for (const arg of cmd.args ?? []) {
    const name = toParamName(arg.to, 'query');
    if (name && argValues[arg.name] !== undefined) query[name] = argValues[arg.name];
  }
  for (const flag of cmd.flags ?? []) {
    const name = toParamName(flag.to, 'query');
    if (name && flagValues[flag.name] !== undefined) query[name] = flagValues[flag.name];
  }

  const headers: Record<string, string> = {};
  for (const h of cmd.headers ?? []) {
    const v = flagValues[h.from_flag];
    if (v !== undefined && v !== null) headers[h.name] = Array.isArray(v) ? v.map(String).join(',') : String(v);
  }

  let body: unknown;
  let hasBody = false;
  if (bodyDef) {
    const out: Record<string, unknown> = {};
    for (const [path, value] of Object.entries(bodyDef.defaults ?? {})) setJsonPath(out, path, jsonClone(value));
    for (const binding of bodyDef.bindings ?? []) {
      const source = binding.from_arg !== undefined ? argValues[binding.from_arg] : binding.from_flag !== undefined ? flagValues[binding.from_flag] : undefined;
      if (source === undefined || source === null) continue;
      let value: unknown = source;
      if (binding.transform) value = applyTransform(value, binding.transform);
      setJsonPath(out, binding.to, value);
    }
    body = out;
    hasBody = true;
  }

  let tokenType: TokenType | undefined;
  const rawTokenType = values.token_type ?? values.tokenType;
  if (rawTokenType === 'delegated' || rawTokenType === 'app') tokenType = rawTokenType;

  return {
    commandId: cmd.id,
    method,
    path,
    query,
    headers,
    body,
    hasBody,
    tokenType,
    requestSchema,
    responseSchema,
  };
}

function normalizeFlagValue(flag: CuratedFlag, value: unknown): unknown {
  if (flag.type === 'string[]') {
    if (Array.isArray(value)) return value.map((v) => String(v));
    if (typeof value === 'string') return value.trim() === '' ? [] : value.split(',').map((s) => s.trim()).filter(Boolean);
    return [String(value)];
  }
  if (flag.type === 'integer') {
    if (typeof value === 'number') return value;
    if (typeof value === 'string' && /^[+-]?\d+$/.test(value.trim())) return Number.parseInt(value.trim(), 10);
    return value;
  }
  if (flag.type === 'boolean') {
    if (typeof value === 'boolean') return value;
    if (typeof value === 'string') {
      try { return opToBool(value); } catch { return value; }
    }
    return value;
  }
  return value;
}

/** Look up a curated command definition by id (e.g. "calendar.list"). */
export function getCuratedCommand(id: string): CuratedCommand {
  const cmd = CURATED_BY_ID[id];
  if (!cmd) throw new WpsValidationError(`unknown curated command "${id}"`);
  return cmd;
}
