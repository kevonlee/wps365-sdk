# WPS 365 SDK & MCP Server

从 `wps365-cli` 0.3.6（Go / Mach-O x86_64）逆向提取其内嵌 OpenAPI 规范与命令行为后重建的两个开源产物：

- **`@wps365/sdk`** — 完整 TypeScript SDK，覆盖 WPS 365 Open API 的全部 **835 个操作**（814 条路径、3,345 个 component schema）以及 CLI 内置的 **120 个 curated 命令**，内置 OAuth 2.0 全流程客户端。
- **`@wps365/mcp`** — 面向 AI Agent 的 MCP 服务，默认暴露 **124 个 MCP 工具**（120 个与 `wps365-cli mcp tools` 同名同 schema 的 curated 工具 + 4 个全量 API 发现/调用工具），支持 **stdio** 与 **Streamable HTTP** 两种传输。

> 纯静态逆向 + 本地 mock 协议验证；仓库不包含任何真实凭证、Token 或密钥。

[English summary](#english-summary) · [快速开始](#快速开始) · [SDK 文档](packages/wps-sdk/README.md) · [MCP 文档](packages/wps-mcp/README.md)

---

## 目录

- [特性总览](#特性总览)
- [逆向来源与规范统计](#逆向来源与规范统计)
- [仓库结构](#仓库结构)
- [快速开始](#快速开始)
- [认证与配置](#认证与配置)
- [使用 SDK](#使用-sdk)
- [使用 MCP 服务](#使用-mcp-服务)
- [与 wps365-cli 的行为一致性](#与-wps365-cli-的行为一致性)
- [测试与验证](#测试与验证)
- [安全说明](#安全说明)
- [已知边界](#已知边界)
- [许可](#许可)

---

## 特性总览

| 能力 | 说明 |
| --- | --- |
| 全量 OpenAPI SDK | `client.api.<operation>` 覆盖 835 个操作：550 POST / 284 GET / 1 DELETE，含完整 TypeScript 请求/响应类型 |
| Curated 高层 API | `client.curated.<domain>.<command>` 覆盖 9 个域 120 条命令，请求体映射与 CLI 完全一致 |
| OAuth 2.0 | `client_credentials`、设备码（device code）、授权码（authorization code）、`refresh_token`、`WPS365_ACCESS_TOKEN` 直传 |
| Token 持久化 | `MemoryTokenStore` / `FileTokenStore`（0600 + 原子替换），过期前 60 秒自动刷新 |
| API 发现 | `searchOperations()` 全文搜索 835 个操作；`describeOperation()` 返回参数、scope、请求/响应 JSON Schema 及传递引用的 `definitions` |
| 流式响应 | 15 个 `text/event-stream` 操作默认返回 `ReadableStream<Uint8Array>` |
| MCP 工具 | 默认 124 个；`--domains` 按域裁剪；`--all-operations` 可展开为 959 个工具 |
| MCP 传输 | stdio（Claude Code / omp / Cursor 等）；Streamable HTTP（Bearer 鉴权、`Mcp-Session-Id` 会话、CORS、并发共享） |
| CLI | `wps-mcp login / logout / status / config / tools / serve` |

## 逆向来源与规范统计

目标二进制为 `wps365-cli` 0.3.6。分析流程：

1. 使用 [zword](https://github.com/sai2fast/zword) MCP（`inspect_artifact` / `list_functions` / `decompile` / `xrefs` / `search_strings` / `read_native_bytes`）反编译 Go 符号（`main`、`internal/auth`、`internal/config`、`internal/ops`、`internal/mcp` 等）并解析字符串常量。
2. 发现 CLI 首次运行时将内嵌的 `api.yaml` 与 `curated.yaml` 解包到 `~/Library/Application Support/wps365-cli/spec/`；本仓库 `specs/` 即该快照。
3. 通过本地 mock HTTP 服务动态运行 CLI（`--dry-run`、设备登录、`mcp tools --json` 等），逐一核对 OAuth 表单、请求头、查询编码、body 映射、错误格式和 MCP 工具 schema。

| 统计项 | 数量 |
| --- | ---: |
| OpenAPI 路径 | 814 |
| OpenAPI 操作 | 835（POST 550 / GET 284 / DELETE 1） |
| Component schema | 3,345 |
| 带请求 schema 的操作 | 490 |
| 带响应 schema 的操作 | 818 |
| SSE（`text/event-stream`）操作 | 15 |
| 请求体内容类型 | `application/json`、`multipart/form-data` |
| Curated 命令 | 120（9 个域） |

Curated 命令分布：

| 域 | 命令数 | 域 | 命令数 |
| --- | ---: | --- | ---: |
| `calendar` | 25 | `drive` | 23 |
| `im` | 15 | `dbsheet` | 14 |
| `meeting` | 13 | `airpage` | 9 |
| `airsheet` | 8 | `mail` | 8 |
| `user` | 5 | 合计 | **120** |

关键默认值：

- API Base：`https://openapi.wps.cn`
- Token 端点：`${apiBase}/oauth2/token`
- 授权端点：`${apiBase}/oauth2/auth`
- 设备码端点：`${apiBase}/oauth2/device/authorize`（由授权端点推导；若自定义授权 URL 不含 `/oauth2/auth`，则在末尾追加 `/oauth2/device/authorize`）
- 默认 redirect URI：`http://localhost:18365/callback`
- 设备码轮询 `slow_down` 间隔增量：5000 ms
- Token 过期预刷新窗口：60 s

## 仓库结构

```text
.
├── README.md                      # 本文件
├── LICENSE                        # MIT
├── package.json                   # workspace 脚本与共享 devDependencies
├── pnpm-workspace.yaml
├── tsconfig.base.json
├── specs/
│   ├── api.yaml                   # 逆向提取的 OpenAPI 3.0 规范（814 路径 / 835 操作 / 3345 schema）
│   └── curated.yaml               # 逆向提取的 120 条 curated 命令定义
├── scripts/
│   └── generate.mjs               # 从 specs 生成类型、操作元数据、curated 目录与运行时 openapi.json
└── packages/
    ├── wps-sdk/                   # @wps365/sdk
    │   ├── README.md
    │   ├── package.json
    │   ├── src/
    │   │   ├── client.ts          # WpsClient：request / apiCall / curated / search / describe
    │   │   ├── oauth.ts           # WpsOAuth：token 获取、刷新、设备码、授权码
    │   │   ├── config.ts          # 端点解析、环境变量、scope/时长归一化
    │   │   ├── token-store.ts     # MemoryTokenStore / FileTokenStore
    │   │   ├── curated-engine.ts  # flag 默认值、body 绑定、transform 管线、dispatch 路由
    │   │   ├── operations.ts      # 操作搜索、模板/具体路径匹配
    │   │   ├── spec.ts            # 请求/响应 schema 解析与引用收集
    │   │   ├── errors.ts          # WpsError / WpsApiError / WpsAuthError / WpsValidationError
    │   │   └── generated/         # 自动生成（勿手改）
    │   └── test/                  # vitest 单测（mock HTTP）
    └── wps-mcp/                   # @wps365/mcp
        ├── README.md
        ├── package.json
        ├── src/
        │   ├── cli.ts             # wps-mcp 命令行入口
        │   ├── config.ts          # 配置合并：env > wps-mcp config > wps365-cli config
        │   ├── server.ts          # MCP Server 与工具调度
        │   ├── tools.ts           # 工具 schema 生成（curated + generic + all-operations）
        │   └── http.ts            # Streamable HTTP 传输（会话管理、Bearer 鉴权、CORS）
        └── test/                  # vitest：in-memory / HTTP / stdio / CLI 端到端
```

## 快速开始

要求：**Node.js ≥ 18**、**pnpm 11.7.0**（`corepack enable && corepack prepare pnpm@11.7.0 --activate`）。

```sh
git clone https://github.com/kevonlee/wps365-sdk.git
cd wps365-sdk
pnpm install --no-frozen-lockfile
pnpm build        # 生成 packages/*/dist
pnpm typecheck    # 两个包均严格类型检查
pnpm test         # 构建后运行全部测试：SDK 33 + MCP 9
```

修改 `specs/` 后重新生成代码：

```sh
pnpm generate     # 等价于 node scripts/generate.mjs
```

发布/分发说明：两个包当前通过 workspace 使用（`workspace:*`），未发布到 npm。可执行 `pnpm --filter @wps365/mcp exec npm pack` 或 `pnpm --filter @wps365/sdk exec npm pack` 打包后离线分发；若发布到 npm 需将 `"@wps365/sdk": "workspace:*"` 改为对应版本号。

## 认证与配置

### 配置优先级

`wps-mcp` 与 SDK 的凭证/端点合并顺序：

1. **环境变量**（`WPS365_*`）最高优先；
2. `wps-mcp` 自有配置：`~/.config/wps365-mcp/config.json`（可通过 `WPS_MCP_CONFIG_DIR` 或 `XDG_CONFIG_HOME` 覆盖）；
3. `wps365-cli` 的 `config.json`：仅复用非敏感的 `client_id`、`api_base`、`redirect_uri`；**不读取、不解密** CLI 的加密 secret/token。

Token 存储：`~/.config/wps365-mcp/tokens.json`（文件 0600，目录 0700，原子替换）。

### 环境变量

| 变量 | 说明 | 默认值 |
| --- | --- | --- |
| `WPS365_ACCESS_TOKEN` | 直接 Bearer Token，优先级最高，跳过所有 OAuth 获取 | — |
| `WPS365_CLIENT_ID` | OAuth 应用 ID | — |
| `WPS365_CLIENT_SECRET` | OAuth 应用 Secret（confidential client） | — |
| `WPS365_AUTH` | 身份模式：`auto` / `delegated` / `app` | `auto` |
| `WPS365_API_BASE` | API Base URL | `https://openapi.wps.cn` |
| `WPS365_AUTH_URL` | 授权端点 | `${apiBase}/oauth2/auth` |
| `WPS365_TOKEN_URL` | Token 端点 | `${apiBase}/oauth2/token` |
| `WPS365_DEVICE_AUTH_URL` | 设备码端点 | 由授权端点推导 |
| `WPS365_REDIRECT_URI` | 授权码回调地址 | `http://localhost:18365/callback` |
| `WPS365_TIMEOUT` | HTTP 超时，支持 `30s` / `2m` / `1h` / 毫秒 / `0`/`none` | 无超时 |
| `WPS_MCP_CONFIG_DIR` | `wps-mcp` 配置与 token 目录 | `~/.config/wps365-mcp`（或 `$XDG_CONFIG_HOME/wps365-mcp`） |
| `WPS_MCP_HTTP_TOKEN` | HTTP 传输 Bearer Token | 未指定时随机生成并打印到 stderr |

### 身份模式 `auto` 的解析顺序

1. `WPS365_ACCESS_TOKEN` 存在 → 直接使用（不调用 token 端点）；
2. 存在可用的 delegated token（未过期，或可通过 refresh_token 刷新）→ 使用用户身份；
3. 否则若配置了 client_id + client_secret → 使用 `client_credentials` 应用身份；
4. 否则抛出 `WpsAuthError`，并提示配置凭证或登录方式。

### 手动配置并登录

```sh
# 1) 保存应用凭证（只写入 wps-mcp 自己目录，0600）
node packages/wps-mcp/dist/cli.js config set \
  --client-id <YOUR_CLIENT_ID> --client-secret <YOUR_CLIENT_SECRET> \
  --mode auto

# 2) 设备码登录（浏览器打开验证页并输入/确认 user code）
node packages/wps-mcp/dist/cli.js login --device \
  --scopes "kso.calendar.readwrite,kso.drive.readwrite"

# 3) 查看状态（不输出密钥与 token 明文）
node packages/wps-mcp/dist/cli.js status
```

或直接使用环境变量：

```sh
export WPS365_ACCESS_TOKEN=...
# 或
export WPS365_CLIENT_ID=... WPS365_CLIENT_SECRET=...
```

## 使用 SDK

完整文档见 [packages/wps-sdk/README.md](packages/wps-sdk/README.md)。

```ts
import { WpsClient, FileTokenStore } from '@wps365/sdk';

const client = new WpsClient({
  clientId: process.env.WPS365_CLIENT_ID,
  clientSecret: process.env.WPS365_CLIENT_SECRET,
  mode: 'auto',
  store: new FileTokenStore(`${process.env.HOME}/.config/wps365-mcp/tokens.json`),
});

// 全量 OpenAPI 操作（835 个，完整类型）
const calendars = await client.api.getCalendars({ query: { page_size: 20 } });

const event = await client.api.postCalendarsByCalendarIdEventsCreate({
  path: { calendar_id: 'primary' },
  headers: { 'X-Kso-Id-Type': 'internal' },
  body: {
    summary: '周会',
    start_time: { datetime: '2026-01-15T14:30:00+08:00' },
    end_time: { datetime: '2026-01-15T15:30:00+08:00' },
  },
});

// Curated 高层命令（与 CLI 一致，含默认值、转换管线、dispatch 路由）
const list = await client.curated.calendar.list({ 'page-size': 10 });
const created = await client.curated.calendar.event.create({
  'calendar-id': 'primary',
  name: '周会',
  start: '2026-01-15T14:30:00+08:00',
  end: '2026-01-15T15:30:00+08:00',
  reminders: '30,10', // -> [{ minutes: 30 }, { minutes: 10 }]
});
await client.curated.im.message.send({ to: 'u1,u2', text: 'hello' });

// 搜索与 schema 描述
const found = client.searchOperations('events create', { method: 'POST', limit: 10 });
const desc = client.describeOperation('postCalendarsByCalendarIdEventsCreate');
// desc.request.schema / desc.response.schema / desc.response.definitions

// 通用调用（模板或具体路径；未知路径会拒绝）
const raw = await client.apiCall({
  method: 'GET',
  path: '/v7/calendars',
  query: { page_size: 5 },
  token_type: 'delegated',
});

// OAuth 辅助
const { url, state } = client.oauth.buildAuthorizationUrl({ scopes: 'kso.calendar.readwrite' });
await client.oauth.exchangeAuthorizationCode({ code: '...', state });
await client.oauth.loginWithDevice({ scopes: 'kso.calendar.readwrite', onPrompt: console.error });
```

每个操作/curated 方法接受第二个参数 `OpCallOptions`：

```ts
{
  tokenType?: 'delegated' | 'app',     // 覆盖本次调用身份
  signal?: AbortSignal,
  timeoutMs?: number,
  headers?: Record<string, string>,
  responseType?: 'auto' | 'json' | 'text' | 'stream' | 'response',
}
```

## 使用 MCP 服务

完整文档见 [packages/wps-mcp/README.md](packages/wps-mcp/README.md)。

### 默认工具集（124 个）

- **120 个 curated 工具**：名字为命令 ID 的点号/连字符转下划线（`calendar.event.create` → `calendar_event_create`），参数为 CLI 的 `<arg>` 与 `--flag` 名（如 `calendar-id`、`page-size`），额外支持 `token_type`。
- **4 个通用工具**：
  - `wps_search_operations` — 搜索全部 835 个 OpenAPI 操作
  - `wps_describe_operation` — 查看操作元数据、请求/响应 JSON Schema、`definitions`
  - `wps_api_call` — 按 `method + path` 调用任意操作（模板或具体路径）
  - `wps_auth_status` — 查看认证状态（不泄露密钥/token）

`--domains calendar,im` 只保留对应域的 curated 工具；`--all-operations` 额外把 835 个操作各注册为工具（总计 959 个）。

### 启动 stdio（Claude Code / omp / Cursor）

```sh
node packages/wps-mcp/dist/cli.js serve

# Claude Code（用户级）
claude mcp add --scope user wps365 -- node /path/to/wps365-sdk/packages/wps-mcp/dist/cli.js serve

# omp（当前会话）
o2ctl mcp mount wps365 -- node /path/to/wps365-sdk/packages/wps-mcp/dist/cli.js serve
```

通用 MCP 客户端 JSON：

```json
{
  "mcpServers": {
    "wps365": {
      "command": "node",
      "args": ["/path/to/wps365-sdk/packages/wps-mcp/dist/cli.js", "serve"],
      "env": {
        "WPS365_CLIENT_ID": "your-client-id",
        "WPS365_CLIENT_SECRET": "your-client-secret"
      }
    }
  }
}
```

### 启动 Streamable HTTP（多客户端共享）

```sh
node packages/wps-mcp/dist/cli.js serve \
  --transport http --host 127.0.0.1 --port 8765 \
  --http-token "$(openssl rand -hex 24)"
```

- 端点：`POST http://127.0.0.1:8765/mcp`（也支持 `GET`（SSE 流）与 `DELETE` 关闭会话）。
- 鉴权：`Authorization: Bearer <token>`；未设置 `--http-token`/`WPS_MCP_HTTP_TOKEN` 时随机生成并打印到 stderr。
- 会话：首次 `initialize` 返回 `Mcp-Session-Id`，后续请求携带该头；无 token → 401，缺会话 → 400，失效会话 → 404。
- 可选 `--cors-origin http://localhost:3000` 允许浏览器跨域。

### `wps-mcp` CLI 速查

```sh
node packages/wps-mcp/dist/cli.js login [--device] [--scopes a,b] [--no-browser]
node packages/wps-mcp/dist/cli.js logout
node packages/wps-mcp/dist/cli.js status
node packages/wps-mcp/dist/cli.js config path
node packages/wps-mcp/dist/cli.js config get
node packages/wps-mcp/dist/cli.js config set [--client-id ID] [--client-secret SECRET] \
  [--api-base URL] [--auth-url URL] [--token-url URL] [--device-auth-url URL] \
  [--redirect-uri URL] [--mode auto|delegated|app]
node packages/wps-mcp/dist/cli.js tools [--domains a,b] [--all-operations] [--json]
node packages/wps-mcp/dist/cli.js serve [--transport stdio|http] [--host HOST] [--port PORT] \
  [--listen HOST:PORT] [--http-token TOKEN] [--cors-origin ORIGIN] \
  [--domains a,b] [--all-operations]
```

`config set` 写入 `~/.config/wps365-mcp/config.json`（0600），`config get` 对 `clientSecret` 脱敏显示为 `***`。传入空字符串可删除该字段。

## 与 wps365-cli 的行为一致性

| 方面 | 一致性实现 |
| --- | --- |
| 端点与环境变量 | `WPS365_*` 同名；API Base 默认值与设备码端点推导规则一致 |
| OAuth 表单 | `application/x-www-form-urlencoded`，字段名为 `snake_case`；设备码 `grant_type=urn:ietf:params:oauth:grant-type:device_code`；scope 归一化（拆分、去重、排序、空格连接） |
| Token 刷新 | 过期前 60 s 刷新；响应未带新 `refresh_token` 时保留旧值；新增 `expires_in`/`expires_at` 解析 |
| 请求构造 | 查询键字典序编码（与 Go `url.Values.Encode` 一致）、数组重复同名键、布尔 `true`/`false`；路径参数 URL 编码；JSON body + `Content-Type: application/json`；`Authorization: Bearer` |
| Curated 映射 | flag 默认值（含 `false`、空串、默认数组）、`split_csv \| to_int \| wrap(...)` 自动数组映射、body defaults 按 JSON 路径、dispatch 路由替换/丢弃 body、header 映射、必填校验与错误提示 |
| 错误模型 | 非 2xx 抛 `WpsApiError`，消息形如 `api request failed with status 401: {"code":...,"msg":"..."}`；保留 `status`、`body`、`code`、`msg`、`url` |
| MCP 工具 schema | 120 个 curated 工具名、`properties`、`required`、`type`、`default`、`enum`、`description` 与 `wps365-cli mcp tools --json` 对比 0 差异（除额外新增的 `token_type`） |
| API 路径校验 | 未知操作路径在发出请求前拒绝：`no <METHOD> operation matched path "<path>"` |

## 测试与验证

```sh
pnpm typecheck   # @wps365/sdk + @wps365/mcp 通过
pnpm test        # 构建后运行：SDK 33 + MCP 9 = 42 个测试全部通过
```

覆盖范围：

- **SDK（33）**：配置辅助（端点推导、scope 归一化、时长解析）；OAuth（client_credentials 缓存、env token、refresh 保留 refresh_token、auto 模式回退、无凭证报错、设备码 pending/slow_down/持久化、授权码、API 错误）；curated 引擎（body defaults/bindings/transform/dispatch/校验、查询编码、嵌套命令）；OpenAPI（835 操作唯一性、生成调用、SSE、`responseType`、路径匹配、搜索/描述 schema、非 JSON 错误）。
- **MCP（9）**：工具目录（124 工具、schema 与 CLI 对齐、域过滤、959 全展开）；in-memory 协议调用各工具与错误；Streamable HTTP（401/400/404、会话协商、工具调用）；CLI 端到端（`login --device` 落盘与 `status`、stdio `serve`、`config set/get` 脱敏）。
- **动态核对**：逆向期间用本地 mock HTTP 服务运行 `wps365-cli`，对比验证 OAuth 表单、请求体、响应错误及 `mcp tools` 输出。

## 安全说明

- 仓库不含真实凭证；测试使用本地 mock 客户端与假 token。
- `wps-mcp` 配置文件与 token 文件以 `0600` 写入，目录 `0700`，原子替换；`status`/`config get` 不输出 secret 与 token 明文。
- 不读取 `wps365-cli` 钥匙串/加密存储中的 secret 或 token；仅读取其 `config.json` 的非敏感字段（`client_id`、`api_base`、`redirect_uri`）。
- HTTP 传输默认绑定 `127.0.0.1` 并要求 Bearer Token；如需对公网暴露，请置于 TLS 反向代理后并限制访问来源。

## 已知边界

- 内置规范为 `wps365-cli` 0.3.6 的快照；WPS 官方更新后可从新版 CLI 重新提取 `specs/api.yaml`、`specs/curated.yaml` 并执行 `pnpm generate`。
- CLI 的 `config init` 浏览器应用绑定、`update` 自更新、表格/jq 终端展示等交互功能不在 SDK/MCP 范围内；应用凭证通过环境变量或 `wps-mcp config set` 提供。
- 依赖真实的 WPS 365 应用凭证（`client_id`/`client_secret`）或用户 Token 才能直连 `openapi.wps.cn`；仓库测试均基于本地 mock。
- `@wps365/sdk` 与 `@wps365/mcp` 尚未发布到 npm；当前以 workspace/源码方式构建使用。

## English summary

A TypeScript SDK (`@wps365/sdk`) and MCP server (`@wps365/mcp`) for the WPS 365 Open API, reconstructed from the `wps365-cli` 0.3.6 binary:

- **835 typed OpenAPI operations** (814 paths, 3,345 schemas) under `client.api.*`
- **120 curated commands** under `client.curated.*`, with CLI-identical request mapping (defaults, transforms, dispatch routes, headers)
- Full **OAuth 2.0** support: client credentials, device code, authorization code, refresh token, env access token
- MCP server with **124 default tools** (120 curated + 4 discovery/call tools), optional `--all-operations` (959 tools), stdio and Streamable HTTP transports, bearer-authenticated sessions
- Parity-checked against `wps365-cli` via static analysis (zword MCP) and dynamic mock probes

```sh
pnpm install --no-frozen-lockfile && pnpm build && pnpm test
node packages/wps-mcp/dist/cli.js config set --client-id <id> --client-secret <secret>
node packages/wps-mcp/dist/cli.js login --device --scopes "kso.calendar.readwrite"
node packages/wps-mcp/dist/cli.js serve
```

## 许可

MIT © kevonlee。详见 [LICENSE](LICENSE)。
