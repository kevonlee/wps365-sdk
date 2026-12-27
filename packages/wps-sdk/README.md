# @wps365/sdk

WPS 365 Open API 的完整 TypeScript SDK：**835 个类型化 OpenAPI 操作** + **120 个与 `wps365-cli` 行为一致的 curated 命令** + **OAuth 2.0 全流程认证** + **API 搜索与 Schema 描述**。

零运行时依赖（仅使用 Node.js 内置 `fetch`、`node:fs`、`node:path` 等），支持 Node.js ≥ 18 与任意 ESM 运行时（Bun/Deno 需提供 `node:` 兼容）。

> 本包位于 [wps365-sdk](../../README.md) monorepo 中，当前通过 workspace 构建使用，未发布到 npm。

---

## 目录

- [特性](#特性)
- [构建与导入](#构建与导入)
- [快速开始](#快速开始)
- [客户端配置](#客户端配置)
- [认证与 Token 管理](#认证与-token-管理)
- [调用 OpenAPI 操作（client.api）](#调用-openapi-操作-clientapi)
- [调用 Curated 命令（client.curated）](#调用-curated-命令-clientcurated)
- [底层请求与通用调用](#底层请求与通用调用)
- [API 搜索与 Schema 描述](#api-搜索与-schema-描述)
- [错误模型](#错误模型)
- [Curated 引擎工具函数](#curated-引擎工具函数)
- [完整 Curated 命令目录（120）](#完整-curated-命令目录120)
- [生成代码与重新生成](#生成代码与重新生成)
- [测试](#测试)
- [已知边界](#已知边界)
- [许可](#许可)

---

## 特性

| 模块 | 能力 |
| --- | --- |
| `client.api` | 835 个生成操作（550 POST / 284 GET / 1 DELETE），带完整请求/响应 TypeScript 类型 |
| `client.curated` | 120 个与 CLI 行为一致的高层命令（9 个域），自动处理默认值、转换管线、body 绑定、dispatch 路由与请求头 |
| `WpsOAuth` | `client_credentials`、设备码、授权码、`refresh_token`、`WPS365_ACCESS_TOKEN`；过期前 60 s 自动刷新 |
| Token Store | 内存 / JSON 文件（0600 权限 + 原子替换）；可自定义 `TokenStore` |
| 发现与描述 | `searchOperations()` 全文搜索 835 个操作；`describeOperation()` 返回参数、scope、请求/响应 JSON Schema 及传递引用的 `definitions` |
| 流式响应 | 15 个 `text/event-stream` 操作返回 `ReadableStream<Uint8Array>`；可切换 `responseType` |
| 请求控制 | 每次调用可指定 `tokenType`、`AbortSignal`、`timeoutMs`、额外请求头、响应模式 |
| 错误模型 | `WpsApiError` 保留 HTTP 状态、原始 body、`code`、`msg` 与 URL；参数校验错误为 `WpsValidationError` |

## 构建与导入

```sh
# 在仓库根目录
pnpm install --no-frozen-lockfile
pnpm --filter @wps365/sdk build      # 输出 packages/wps-sdk/dist
pnpm --filter @wps365/sdk typecheck
pnpm --filter @wps365/sdk test
```

在 monorepo 的其他包中：

```json
{ "dependencies": { "@wps365/sdk": "workspace:*" } }
```

```ts
import {
  WpsClient,
  WpsOAuth,
  FileTokenStore,
  MemoryTokenStore,
  WpsError,
  WpsApiError,
  WpsAuthError,
  WpsValidationError,
} from '@wps365/sdk';
```

包导出：

- `.` → `dist/index.js`（完整 API）
- `./spec` → `dist/generated/openapi.json`（带运行时 OpenAPI 3.0 规范的 JSON）

## 快速开始

```ts
import { WpsClient } from '@wps365/sdk';

// 默认读取环境变量 WPS365_ACCESS_TOKEN / WPS365_CLIENT_ID / WPS365_CLIENT_SECRET 等
const client = new WpsClient({
  clientId: process.env.WPS365_CLIENT_ID,
  clientSecret: process.env.WPS365_CLIENT_SECRET,
  mode: 'auto', // auto | delegated | app
});

// 1) 全量 OpenAPI 操作
const calendars = await client.api.getCalendars({ query: { page_size: 20 } });
console.log(calendars.data.items);

const created = await client.api.postCalendarsByCalendarIdEventsCreate({
  path: { calendar_id: 'primary' },
  headers: { 'X-Kso-Id-Type': 'internal' },
  body: {
    summary: '周会',
    start_time: { datetime: '2026-01-15T14:30:00+08:00' },
    end_time: { datetime: '2026-01-15T15:30:00+08:00' },
  },
});

// 2) Curated 高层命令（CLI 同等请求映射）
const list = await client.curated.calendar.list({ 'page-size': 10 });
const event = await client.curated.calendar.event.create({
  'calendar-id': 'primary',
  name: '周会',
  start: '2026-01-15T14:30:00+08:00',
  end: '2026-01-15T15:30:00+08:00',
  reminders: '30,10',
});
await client.curated.im.message.send({ to: 'u1,u2', text: 'hello' });

// 3) 搜索并查看任意操作 schema
const found = client.searchOperations('events create', { method: 'POST', limit: 10 });
const desc = client.describeOperation('postCalendarsByCalendarIdEventsCreate');
console.log(desc.request?.schema, desc.response?.definitions);
```

## 客户端配置

```ts
new WpsClient(options?: WpsClientOptions)
```

| 选项 | 类型 | 说明 |
| --- | --- | --- |
| `apiBase` | `string` | API Base，默认取 `WPS365_API_BASE`，否则 `https://openapi.wps.cn` |
| `authUrl` | `string` | 授权端点，默认 `${apiBase}/oauth2/auth`（可由 `WPS365_AUTH_URL`） |
| `tokenUrl` | `string` | Token 端点，默认 `${apiBase}/oauth2/token`（可由 `WPS365_TOKEN_URL`） |
| `deviceAuthUrl` | `string` | 设备码端点，默认由 `authUrl` 推导（可由 `WPS365_DEVICE_AUTH_URL`） |
| `redirectUri` | `string` | 授权码回调地址，默认 `http://localhost:18365/callback` |
| `clientId` | `string` | OAuth 应用 ID（回退 `WPS365_CLIENT_ID`） |
| `clientSecret` | `string` | OAuth 应用 Secret（回退 `WPS365_CLIENT_SECRET`） |
| `accessToken` | `string` | 固定 Bearer Token（优先于 env / OAuth） |
| `mode` | `'auto' \| 'delegated' \| 'app'` | 默认 `auto`（回退 `WPS365_AUTH`） |
| `timeoutMs` | `number` | 请求超时（毫秒；回退 `WPS365_TIMEOUT`，支持 `30s`/`2m` 解析） |
| `userAgent` | `string` | 默认 `wps365-sdk/0.1.0` |
| `fetch` | `typeof fetch` | 自定义 fetch 实现（测试/代理） |
| `env` | `Record<string,string \| undefined>` | 环境变量源，默认 `process.env` |
| `store` | `TokenStore` | delegated token 存储，默认 `MemoryTokenStore` |
| `oauth` | `WpsOAuth` | 复用已配置的 OAuth 管理器（此时忽略上面的端点/凭证选项） |

实例上的公开属性：`client.oauth`（`WpsOAuth`）、`client.endpoints`（解析后的 5 个端点）、`client.userAgent`、`client.timeoutMs`、`client.api`（835 个生成方法）、`client.curated`（120 个 curated 方法）。

`WpsOAuthOptions` 与上述相同，另支持：

| 选项 | 说明 |
| --- | --- |
| `expirySkewMs` | 过期预刷新窗口，默认 `60000` ms |
| `now` | 时钟函数（测试注入），默认 `Date.now` |
| `pollIntervalMs` | 覆盖设备码响应中的 `interval` |
| `slowDownIncrementMs` | 设备码 `slow_down` 时轮询间隔增量，默认 `5000` ms |

## 认证与 Token 管理

### 环境变量

| 变量 | 作用 |
| --- | --- |
| `WPS365_ACCESS_TOKEN` | 直接 Bearer Token，优先级最高（`getAccessToken` 返回 `{ token, mode: 'env' }`） |
| `WPS365_CLIENT_ID` / `WPS365_CLIENT_SECRET` | 应用凭证 |
| `WPS365_AUTH` | `auto` / `delegated` / `app` |
| `WPS365_API_BASE` / `WPS365_AUTH_URL` / `WPS365_TOKEN_URL` / `WPS365_DEVICE_AUTH_URL` / `WPS365_REDIRECT_URI` | 端点覆盖 |
| `WPS365_TIMEOUT` | 超时：`30s`、`2m`、`2min`、`1h`、毫秒数字；`0`/`none`/`off` 表示不超时 |

### 身份模式解析

| 模式 | 行为 |
| --- | --- |
| `env`（存在 `WPS365_ACCESS_TOKEN`） | 永远直接使用该 Token，不调用任何 token 端点 |
| `auto` | `WPS365_ACCESS_TOKEN` → 可用/可刷新的 delegated token → `client_credentials`（需 client_id + secret）→ 抛 `WpsAuthError` |
| `delegated` | 仅使用 delegated token（必要时 refresh）；缺失/无法刷新抛 `WpsAuthError` |
| `app` | 仅使用 `client_credentials`；缺少 `clientId`/`clientSecret` 抛 `WpsAuthError` |

### Token 生命周期

- app token 缓存在内存中（过期前 60 s 重新获取）。
- delegated token 读写 `TokenStore` 的 `delegated` 键：`{ accessToken, tokenType, refreshToken, expiresAt, refreshExpiresAt, scope, raw }`（时间均为 epoch ms）。
- 响应含 `expires_in` 或 `expires_at` 时更新 `expiresAt`；含 `refresh_token` 时更新，否则保留旧 `refreshToken`；`refresh_token_expires_in` / `refresh_token_expires_at` 同样解析。
- 刷新使用 `grant_type=refresh_token&refresh_token=...&client_id=...&client_secret=...`。

### 登录与登出

```ts
const client = new WpsClient({
  clientId: 'cid',
  clientSecret: 'csec',
  store: new FileTokenStore('/path/to/tokens.json'), // 权限 0600，目录 0700
});

// 设备码登录
const token = await client.oauth.loginWithDevice({
  scopes: 'kso.calendar.readwrite,kso.drive.readwrite', // 或 string[]
  onPrompt: ({ deviceCode, userCode, verificationUri, verificationUriComplete, expiresIn, interval }) => {
    console.error(verificationUriComplete || verificationUri);
  },
});

// 分步设备码：先申请再轮询
const info = await client.oauth.requestDeviceAuthorization('kso.calendar.readwrite');
const polled = await client.oauth.pollDeviceToken(info);

// 授权码流程
const { url, state } = client.oauth.buildAuthorizationUrl({ scopes: 'kso.calendar.readwrite' });
// 用户访问 url 后回调携带 code；校验 state 后交换
const exchanged = await client.oauth.exchangeAuthorizationCode({ code: '...', state });

// 状态与登出
const status = await client.authStatus(); // 也可 client.oauth.status()
await client.oauth.logout();

// 直接获取 token（用于自定义请求）
const { token, mode } = await client.oauth.getAccessToken('auto');
```

其他 `WpsOAuth` 方法：`exchangeClientCredentials(signal?)`、`refreshDelegated(current?, signal?)`、`saveDelegatedToken(token)`、`getDelegatedToken()`、`status()`。

`status()` / `client.authStatus()` 返回：

```ts
{
  mode: 'auto' | 'delegated' | 'app',
  apiBase: string,
  tokenUrl: string,
  authUrl: string,
  deviceAuthUrl: string,
  redirectUri: string,
  clientIdConfigured: boolean,
  clientSecretConfigured: boolean,
  envAccessToken: boolean,
  delegated: {
    available: boolean,
    expired: boolean,
    hasRefresh: boolean,
    expiresAt: string | null,          // ISO 时间
    refreshExpiresAt: string | null,   // ISO 时间
    scope: string | null,
  },
}
```

### Token Store 接口

```ts
interface TokenStore {
  get(key: string): Promise<StoredToken | undefined>;
  set(key: string, token: StoredToken): Promise<void>;
  delete(key: string): Promise<void>;
}
```

- `MemoryTokenStore`：进程内保存。
- `FileTokenStore(path)`：JSON 文件，写入时 `mkdir -p`（0700）、临时文件 + rename 原子替换、`chmod 0600`；读失败/不存在返回空。

### 工具函数

```ts
import {
  deriveDeviceAuthUrl,
  normalizeScopes,
  scopeList,
  parseDurationMs,
  resolveEndpoints,
} from '@wps365/sdk';

normalizeScopes('kso.drive.read, kso.calendar.readwrite,kso.drive.read');
// => 'kso.calendar.readwrite kso.drive.read'
parseDurationMs('2min'); // => 120000
```

| 常量 | 值 |
| --- | --- |
| `DEFAULT_API_BASE` | `https://openapi.wps.cn` |
| `DEFAULT_REDIRECT_URI` | `http://localhost:18365/callback` |
| `DEVICE_CODE_GRANT_TYPE` | `urn:ietf:params:oauth:grant-type:device_code` |

## 调用 OpenAPI 操作（client.api）

`client.api` 为每个 OpenAPI 操作生成一个强类型方法，名称为 `method + PascalCase(path segments)`，例如：

```ts
// GET /v7/calendars
await client.api.getCalendars({ query: { page_size: 20, page_token: '...' } });

// POST /v7/calendars/{calendar_id}/events/create
await client.api.postCalendarsByCalendarIdEventsCreate({
  path: { calendar_id: 'primary' },
  headers: { 'X-Kso-Id-Type': 'internal' },
  body: { summary: '周会', start_time: { datetime: '...' }, end_time: { datetime: '...' } },
});
```

输入对象字段：

| 字段 | 说明 |
| --- | --- |
| `path` | 路径参数对象（模板变量名 → 值），自动 `encodeURIComponent` |
| `query` | 查询参数对象；数组重复同名键，`undefined` 忽略，键按字典序编码 |
| `headers` | 请求头（与鉴权/Content-Type/User-Agent 合并；大小写不敏感覆盖由 `Headers` 处理） |
| `body` | JSON 请求体（按生成类型推导） |

返回值为响应体反序列化结果（生成的 typed response；SSE 操作默认返回 `ReadableStream<Uint8Array>`）。

相关导出类型：`GeneratedOperations`、`OperationName`、`paths`、`components`（来自生成的 OpenAPI 类型）。

> 生成规范细节：`requestSchema` 490 个、`responseSchema` 818 个操作；其中少数通用响应/请求若在生成时缺少 schema 名，则类型可能较宽松，可用 `apiCall`/`describeOperation` 查看原始 schema。

## 调用 Curated 命令（client.curated）

方向：`client.curated.<域>.<子域...>.<命令>(input, options?)`，点号变嵌套属性；带连字符的段用下标访问：

```ts
await client.curated.calendar.list({ 'page-size': 10 });
await client.curated.calendar.event.create({
  'calendar-id': 'primary',
  name: '周会',
  start: '2026-01-15T14:30:00+08:00',
  end: '2026-01-15T15:30:00+08:00',
  reminders: '30,10',
});
await client.curated['calendar']['event-room'].list({ 'calendar-id': 'c1', 'event-id': 'e1' });
await client.curated.im.message.send({ to: 'u1,u2', text: 'hello' });
await client.curated.user.get({ identifier: 'u1', type: 'email' });
```

输入对象统一使用 CLI 的 **参数名** 作为 key：

- 位置参数：`<calendar-id>` → `'calendar-id'`；`<identifier>` → `identifier`
- 选项 flag：`--page-size 10` → `'page-size': 10`；`--status active,disabled` → `status: ['active', 'disabled']`（或字符串由引擎归一化）
- 可选额外字段 `token_type: 'delegated' | 'app'` 指定本次身份（也可用第二个参数 `{ tokenType }`）
- 类型：`string` / `integer` / `boolean` / `string[]`；flag 默认值（含 `false`、`""`、默认数组）由引擎自动应用
- 缺失必填参数抛 `WpsValidationError`，信息列出缺失参数名

映射规则与 `wps365-cli` 相同：

1. 应用 `args`（必填校验）与 `flags`（默认值 + `required` 校验）；
2. 若命令含 `dispatch`，按 flag 值选择路由（未指定时用默认值/基础命令），路由可替换 method、path、body、schema；
3. 路径模板 `{name}` 用参数填充并编码；
4. `query`/`headers` 按 `to` / `headers` 映射；
5. `body`：先按 JSON 路径写入 `defaults`，再对每个 binding 取值（`from_arg`/`from_flag`）、运行 `transform` 管线、按 `to` 路径写入。

### 动态调用

调用 `client.callCurated(id, input, options)` 可用点号 ID 动态调用（CLI 或 Agent 常用）：

```ts
await client.callCurated('calendar.event.create', {
  'calendar-id': 'primary',
  start: '2026-01-15T14:30:00+08:00',
  end: '2026-01-15T15:30:00+08:00',
});
```

## 底层请求与通用调用

### `client.request(req, options?)`

```ts
interface RawRequest {
  method: string;                       // GET / POST / DELETE ...
  path: string;                         // 以 / 开头；不会自动匹配/校验
  pathParams?: Record<string, unknown>; // 替换 path 中的 {name}
  query?: Record<string, unknown>;
  headers?: Record<string, string>;
  body?: unknown;
  tokenType?: 'delegated' | 'app';
}
```

- 返回解析后的 JSON；SSE 返回 `ReadableStream`；非 2xx 抛 `WpsApiError`。
- 请求头自动包含 `Authorization: Bearer <token>`（除非调用方显式提供 `Authorization`）、有 body 时 `Content-Type: application/json`、`User-Agent`。
- `headers` 中的自定义 `Authorization` 优先于 OAuth 解析。

### `client.apiCall(input, options?)`

```ts
interface ApiCallInput extends RawRequest {
  token_type?: 'delegated' | 'app';     // MCP/JSON 风格别名
}
```

与 `request` 的区别：会先在内置 835 个操作中匹配路径：

- `path` 可以是 **模板**（如 `/v7/calendars/{calendar_id}/events/create`，配合 `pathParams`）或 **具体路径**（如 `/v7/calendars/primary/events/create`，自动反向匹配模板并填充 `pathParams`）
- 匹配按同方法下静态段数最多的模板进行；模板未声明但在 `path` 中的值也可通过 `pathParams` 指定
- 无匹配时在发请求前抛 `WpsValidationError`：`no <METHOD> operation matched path "<path>"`
- 若路径匹配到 SSE 操作且 `responseType: 'auto'`，返回 `ReadableStream<Uint8Array>`

### `OpCallOptions`

| 选项 | 说明 |
| --- | --- |
| `tokenType?: 'delegated' \| 'app'` | 覆盖本次调用的身份（优先于 `auto`） |
| `signal?: AbortSignal` | 取消请求（与超时合并） |
| `timeoutMs?: number` | 本次请求超时，覆盖客户端默认 |
| `headers?: Record<string, string>` | 额外请求头 |
| `responseType?: 'auto' \| 'json' \| 'text' \| 'stream' \| 'response'` | `auto`：JSON / SSE Stream / 文本；`json` 强制 JSON；`text` 原始文本；`stream` 返回 `ReadableStream`；`response` 返回原始 `Response` |

## API 搜索与 Schema 描述

```ts
// 全文搜索（name/method/path/schema 名/scope/参数名），tokens 全部 AND 匹配
const res = client.searchOperations('events create', { method: 'POST', limit: 5, offset: 0 });
// { total, offset, limit, nextOffset, items: OperationMeta[] }

// 也可从模块直接调用
import { searchOperations, matchOperation, resolveOperationRef, OPERATIONS } from '@wps365/sdk';
OPERATIONS.length;                 // 835
const m = matchOperation('GET', '/v7/calendars/abc/events/ev1');
// { meta: { name, method, path, pathParams, ... }, pathParams: { calendar_id: 'abc', event_id: 'ev1' } }

// 描述操作：按生成名称，或 method + path
const desc = client.describeOperation('getCalendars');
const desc2 = client.describeOperation({ method: 'POST', path: '/v7/calendars/{calendar_id}/events/create' });
// 返回 { operation: OperationMeta, request?: SchemaBundle, response?: SchemaBundle }
// SchemaBundle = { name?, schema?, definitions?: Record<string, schema> }
client.describeOperation('getCalendars', { includeDefinitions: false }); // 不带 definitions

// 底层访问
import { loadOpenApiSpec, getOperationSchemas, collectSchemaDefinitions } from '@wps365/sdk';
const spec = loadOpenApiSpec(); // 带补丁的完整 OpenAPI 文档（已补全缺失的 components.responses.error）
```

`OperationMeta` 字段：`name`、`method`、`path`、`pathParams`/`queryParams`/`headerParams`（`ParamMeta[]`）、`requestBodyRequired`、`bodyContentTypes`、`requestSchema?`、`responseContentTypes`、`responseSchema?`、`streaming`、`appScopes`、`delegatedScopes`。

`describeOperation` 的 `definitions` 会递归收集 schema 引用到的全部 component schema（含自身）。

## 错误模型

```ts
import { WpsError, WpsApiError, WpsAuthError, WpsValidationError } from '@wps365/sdk';
```

| 类 | 触发场景 | 关键字段 |
| --- | --- | --- |
| `WpsError` | 所有 SDK 错误基类 | `message` |
| `WpsApiError` | HTTP 非 2xx 响应 | `status`、`statusText`、`body`（解析后的 JSON 或原始文本）、`code?`、`msg?`、`url?` |
| `WpsAuthError` | 缺少凭证、刷新/换取令牌失败、OAuth 错误响应 | `status?`、`code?`、`description?` |
| `WpsValidationError` | 必填参数缺失、无效 dispatch 值、transform 失败、未知操作路径/未知 curated ID | `message` |

`WpsApiError.message` 形如：

```text
api request failed with status 401: {"code":40100001,"msg":"token invalid"}
```

OAuth 错误响应（如设备码 `authorization_pending`、`slow_down`、`access_denied`）由轮询逻辑处理：`authorization_pending` 继续等待，`slow_down` 增加间隔（默认 +5 s），其他错误抛 `WpsAuthError`。

## Curated 引擎工具函数

```ts
import {
  buildCuratedRequest,
  getCuratedCommand,
  applyTransform,
  parseTransform,
  parseJsonPath,
  setJsonPath,
  CURATED_COMMANDS,
  CURATED_BY_ID,
  CURATED_CATALOG,
} from '@wps365/sdk';

// 仅构造请求（不发 HTTP），可用于测试/审计/自定义发送
const req = buildCuratedRequest(getCuratedCommand('calendar.event.create'), {
  'calendar-id': 'primary', start: '...', end: '...', reminders: '30,10',
});
// { commandId, method, path, query, headers, body, hasBody, tokenType?, requestSchema?, responseSchema? }
```

### Transform 管线

字符串形式：`"split_csv | to_int | wrap(minutes)"`，`|` 分隔；参数以 `key=value` 或位置参数形式放在括号内。

| 算子 | 行为 |
| --- | --- |
| `split_csv` | 字符串按逗号拆分、trim、去空；数组递归展开 |
| `to_int` | 数字/布尔/整数字符串转整数，非法抛 `WpsValidationError` |
| `to_bool` | 支持 `1/t/T/TRUE/true/True` 与 `0/f/F/FALSE/false/False` |
| `negate` | 先 `to_bool` 再取反 |
| `parse_json` | 字符串解析 JSON（非字符串原样传递） |
| `wrap(k=v, ...)` | 构造对象：带 `=value` 的键使用常量值，无值键使用当前值；例如 `wrap(type=user, id)` → `{ type: 'user', id: <value> }` |
| `trim` | 字符串去首尾空白 |

**自动数组映射**：当当前值为数组时，`to_int`、`to_bool`、`negate`、`wrap`、`trim` 会逐元素应用；`split_csv` 产出数组后接 `wrap(minutes)` 即得到 `[{ minutes: 30 }, { minutes: 10 }]`。

### JSON 路径

`parseJsonPath('receivers[0].receiver_ids')` → `['receivers', 0, 'receiver_ids']`；`setJsonPath(root, path, value)` 自动创建中间对象/数组。

## 完整 Curated 命令目录（120）

按域分组，命令 ID 即 `client.callCurated(id, ...)` 的 id；工具名规则为点号/连字符转下划线。

<details>
<summary>calendar (25)</summary>

```text
calendar.list  calendar.event.create  calendar.event-room.list  calendar.event-room.add
calendar.event-room.remove  calendar.create  calendar.get  calendar.update  calendar.delete
calendar.subscribe  calendar.unsubscribe  calendar.event.list  calendar.event.get
calendar.event.update  calendar.event.delete  calendar.event-minutes.create
calendar.event.search  calendar.event.respond  calendar.event-instance.list
calendar.event-instance.get  calendar.event-attendee.list  calendar.event-attendee.add
calendar.event-attendee.remove  calendar.free-busy.list  calendar.primary.batch-get
```

</details>

<details>
<summary>im (15)</summary>

```text
im.message.send  im.chat.list  im.chat.get  im.chat.create  im.chat.update  im.chat.delete
im.p2p-chat.get  im.unread-chat.count  im.chat-member.list  im.chat-member.add
im.chat-member.remove  im.chat-message.list  im.chat-message.get  im.chat-message.reply
im.message.recall
```

</details>

<details>
<summary>user (5)</summary>

```text
user.me  user.list  user.get  user.search  user.dept.list
```

</details>

<details>
<summary>mail (8)</summary>

```text
mail.mailbox.list  mail.mailbox-folder.list  mail.mailbox-subfolder.list
mail.message.list  mail.message.get  mail.draft.create  mail.draft.send  mail.message.search
```

</details>

<details>
<summary>drive (23)</summary>

```text
drive.list  drive.get  drive.create  drive.file.list  drive.file.get  drive.file.create
drive.file.delete  drive.file.rename  drive.file.batch-copy  drive.file.batch-move
drive.file.download  drive.file-content.get  drive.file-path.get  drive.file.search
drive.recent-file.list  drive.starred-file.list  drive.frequent-file.list  drive.link.open
drive.link.close  drive.file-version.list  drive.file-version.get  drive.doclib.list
drive.doclib.get
```

</details>

<details>
<summary>dbsheet (14)</summary>

```text
dbsheet.schema.get  dbsheet.sheet.create  dbsheet.sheet.update  dbsheet.sheet.delete
dbsheet.field.create  dbsheet.field.update  dbsheet.field.delete  dbsheet.record.list
dbsheet.record-page.list  dbsheet.record.get  dbsheet.record.search  dbsheet.record.create
dbsheet.record.update  dbsheet.record.delete
```

</details>

<details>
<summary>meeting (13)</summary>

```text
meeting.list  meeting.get  meeting.end  meeting.set-host  meeting.participant.list
meeting.participant.invite  meeting.participant.remove  meeting.minute.list
meeting.minute-summary.get  meeting.minute-transcript.get  meeting.recording.list
meeting.recording-summary.get  meeting.recording-transcript.get
```

</details>

<details>
<summary>airpage (9)</summary>

```text
airpage.create  airpage.get  airpage.block.get  airpage.block.create  airpage.block.update
airpage.block.delete  airpage.import.create  airpage.export.create  airpage.export.get
```

</details>

<details>
<summary>airsheet (8)</summary>

```text
airsheet.file.create  airsheet.worksheet.list  airsheet.worksheet.create
airsheet.data.get  airsheet.data.update  airsheet.data.delete  airsheet.data.find
airsheet.row.create
```

</details>

每个命令的完整参数、默认值、body 绑定与示例来自 `specs/curated.yaml`，生成后在 `CURATED_COMMANDS` / `CURATED_BY_ID` 中可编程读取；`wps-mcp tools --json` 也可导出带描述与 JSON Schema 的工具列表。

## 生成代码与重新生成

`src/generated/` 下文件均由 `scripts/generate.mjs` 从 `specs/api.yaml`、`specs/curated.yaml` 生成，请勿手改：

| 文件 | 内容 |
| --- | --- |
| `openapi.d.ts` | openapi-typescript 生成的 `paths` / `components` 类型 |
| `openapi.json` | 运行时 schema 资产（补全缺失的 `components.responses.error`） |
| `operation-types.ts` | 835 个操作方法的参数/返回类型 `GeneratedOperations` |
| `operations.ts` | 835 条 `OperationMeta`（参数、scope、schema、streaming 等） |
| `curated-catalog.ts` | 120 条 `CuratedCommand` 定义 |
| `curated-types.ts` | `CuratedApi`、`CuratedInputs`、`CuratedResponses` |

重新生成（在仓库根目录）：

```sh
node scripts/generate.mjs   # 或 pnpm generate
pnpm --filter @wps365/sdk build
```

## 测试

```sh
pnpm --filter @wps365/sdk build
cd packages/wps-sdk && ../../node_modules/.bin/vitest run
```

当前 33 个测试：

- `test/oauth.test.ts`：配置辅助（端点推导、scope 归一化、时长解析）；OAuth 全流程（app token 缓存、env token、refresh 保留 refresh_token、auto 回退、无凭证报错、设备码 pending/slow_down/落盘、授权码、API 错误字段）
- `test/curated.test.ts`：120 条命令数、body defaults/bindings、`split_csv|wrap` 映射、dispatch 路由（含丢弃 body）、必填与非法值校验、查询序列化、嵌套调用、transform 引擎与 JSON 路径
- `test/operations.test.ts`：835 操作唯一性、生成调用与 URL/headers/body 编码、查询数组与排序、具体路径匹配与未知路径拒绝、SSE、`responseType`、搜索/描述 schema、非 JSON 错误

所有 HTTP 均通过本地 mock 完成，不访问真实 WPS 服务。

## 已知边界

- 规范快照来自 `wps365-cli` 0.3.6；官方 API 更新后需重新提取 `specs/` 并重新生成。
- 不读取 `wps365-cli` 的加密 secret/token 存储；delegated token 由本 SDK 的 `TokenStore` 管理。
- 未实现 CLI 的浏览器应用绑定（`config init`）、自更新、终端表格/jq 渲染等交互能力。
- 使用 `WpsOAuth` 的默认端点时不需要任何额外配置；自定义端点请同时确认 `WPS365_DEVICE_AUTH_URL` 或授权 URL 推导规则。
- 生成的 `client.api` 对少数无 schema 的操作为宽松类型；需要精确字段时请用 `describeOperation` 查询 JSON Schema。

## 许可

MIT © kevonlee。见仓库根目录 [LICENSE](../../LICENSE)。
