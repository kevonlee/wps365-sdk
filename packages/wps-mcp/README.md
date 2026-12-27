# @wps365/mcp

WPS 365 的 Model Context Protocol (MCP) 服务端。把 **120 个与 `wps365-cli mcp tools` 同名同 schema 的 curated 工具**，加上 **4 个全量 OpenAPI 发现/调用工具**，通过 **stdio** 或 **Streamable HTTP** 提供给 Claude Code、omp、Cursor 等 AI Agent。

- 默认 **124 个 MCP 工具**；`--all-operations` 可展开为 **959 个**（120 curated + 835 个逐操作工具 + 4 通用工具）
- 内置 `wps365-cli` 同款 OAuth 设备码登录、Token 自动刷新与持久化
- 零外部服务依赖（stdio 直接运行；HTTP 为单进程内置 Node `http` 服务）
- 工具 schema、请求映射、错误格式均经逆向核对与测试覆盖

> 位于 [wps365-sdk](../../README.md) monorepo；依赖同仓库 `@wps365/sdk`（`workspace:*`），当前未发布到 npm。

---

## 目录

- [快速开始](#快速开始)
- [认证与配置](#认证与配置)
- [启动服务](#启动服务)
- [接入 MCP 客户端](#接入-mcp-客户端)
- [工具参考](#工具参考)
- [Streamable HTTP 协议细节](#streamable-http-协议细节)
- [CLI 参考](#cli-参考)
- [响应与错误语义](#响应与错误语义)
- [测试](#测试)
- [安全说明](#安全说明)
- [已知边界](#已知边界)
- [许可](#许可)

---

## 快速开始

要求：Node.js ≥ 18、pnpm 11.7.0。

```sh
# 在仓库根目录
pnpm install --no-frozen-lockfile
pnpm --filter @wps365/sdk build
pnpm --filter @wps365/mcp build

CLI="node packages/wps-mcp/dist/cli.js"

# 1) 保存 WPS 365 应用凭证（写入 ~/.config/wps365-mcp/config.json，0600）
$CLI config set --client-id <YOUR_CLIENT_ID> --client-secret <YOUR_CLIENT_SECRET>

# 2) 设备码登录（获取 delegated token，写入 ~/.config/wps365-mcp/tokens.json）
$CLI login --device --scopes "kso.calendar.readwrite,kso.drive.readwrite"

# 3) 查看状态（不输出密钥/token 明文）
$CLI status

# 4) 启动 stdio MCP 服务（供 Claude Code / omp 等连接）
$CLI serve
```

不用配置文件也可以直接用环境变量：

```sh
export WPS365_ACCESS_TOKEN=<user-access-token>       # 最高优先，跳过 OAuth
# 或者
export WPS365_CLIENT_ID=<id> WPS365_CLIENT_SECRET=<secret>   # app 身份或设备码登录
```

查看本服务提供的工具：

```sh
$CLI tools | head
$CLI tools --json | jq '.[0]'                # 包含 inputSchema
$CLI tools --domains calendar --json | jq length
$CLI tools --all-operations | wc -l          # 959
```

## 认证与配置

### 配置优先级

`wps-mcp` 按 **环境变量 > `wps-mcp` 配置文件 > `wps365-cli` 配置文件** 合并：

| 来源 | 位置 | 读取内容 |
| --- | --- | --- |
| 环境变量 | 进程环境 | 全部 `WPS365_*` / `WPS_MCP_*` |
| wps-mcp 配置 | `~/.config/wps365-mcp/config.json`（或 `$XDG_CONFIG_HOME/wps365-mcp`，或 `$WPS_MCP_CONFIG_DIR`） | `clientId`、`clientSecret`、`apiBase`、`authUrl`、`tokenUrl`、`deviceAuthUrl`、`redirectUri`、`mode` |
| wps-mcp token | `~/.config/wps365-mcp/tokens.json` | delegated token（含 refresh_token） |
| wps365-cli 配置 | macOS `~/Library/Application Support/wps365-cli/config.json`；Linux `${XDG_CONFIG_HOME:-~/.config}/wps365-cli/config.json`；Windows `%APPDATA%\wps365-cli\config.json`（可用 `WPS365_CONFIG_DIR` 覆盖） | 仅 `client_id`、`api_base`、`redirect_uri`（**不读取加密的 secret/token**） |

文件写入规则：目录创建为 `0700`，文件为 `0600`，临时文件 + rename 原子替换。

### 环境变量

| 变量 | 说明 | 默认值 |
| --- | --- | --- |
| `WPS365_ACCESS_TOKEN` | 直接 Bearer Token，优先级最高 | — |
| `WPS365_CLIENT_ID` | OAuth 应用 ID | — |
| `WPS365_CLIENT_SECRET` | OAuth 应用 Secret | — |
| `WPS365_AUTH` | `auto` / `delegated` / `app` | `auto` |
| `WPS365_API_BASE` | API Base | `https://openapi.wps.cn` |
| `WPS365_AUTH_URL` | 授权端点 | `${apiBase}/oauth2/auth` |
| `WPS365_TOKEN_URL` | Token 端点 | `${apiBase}/oauth2/token` |
| `WPS365_DEVICE_AUTH_URL` | 设备码端点 | 由授权端点推导 |
| `WPS365_REDIRECT_URI` | 授权码回调 URI | `http://localhost:18365/callback` |
| `WPS365_TIMEOUT` | 上游 HTTP 超时（`30s`、`2m`、`1h`、毫秒、`0`/`none`） | 无超时 |
| `WPS365_CONFIG_DIR` | `wps365-cli` 配置目录 | 平台默认（见上表） |
| `WPS_MCP_CONFIG_DIR` | `wps-mcp` 配置/token 目录 | `~/.config/wps365-mcp`（或 `$XDG_CONFIG_HOME/wps365-mcp`） |
| `WPS_MCP_HTTP_TOKEN` | HTTP 传输 Bearer Token | 未指定 `--http-token` 时随机生成并打印到 stderr |

### 身份模式

- 存在 `WPS365_ACCESS_TOKEN`：直接使用，不访问 token 端点。
- `auto`（默认）：delegated token 可用/可刷新 → 否则 `client_credentials`（app 身份）→ 否则报错提示登录/配置。
- `delegated`：只用用户身份；过期时用 refresh_token 自动刷新（过期前 60 s 即视为需要刷新）。
- `app`：只用 `client_credentials`。
- 每个工具调用可额外传 `token_type: "delegated" | "app"` 覆盖本次身份（与 CLI `--token-type` 对应）。

### 登录流程

`wps-mcp login --device [--scopes a,b] [--no-browser]`：

1. `POST /oauth2/device/authorize`（表单 `client_id` + 规范化后的 `scope`：逗号拆分、trim、去重、排序、空格连接）；
2. 在 stderr 打印验证 URL 与 user code；默认尝试调用系统浏览器打开（`--no-browser` 关闭）；
3. 轮询 `/oauth2/token`（`grant_type=urn:ietf:params:oauth:grant-type:device_code`），处理 `authorization_pending` 与 `slow_down`；
4. 成功后把 token 写入 `tokens.json`，stdout 输出 JSON：

```json
{
  "status": "success",
  "mode": "delegated",
  "access_token_expires_at": 1790000000000,
  "granted_scopes": "kso.calendar.readwrite",
  "token_store": "/home/user/.config/wps365-mcp/tokens.json"
}
```

`wps-mcp logout` 删除存储的 delegated token。

## 启动服务

### stdio（默认）

```sh
$CLI serve
# 可选：
$CLI serve --domains calendar,im
$CLI serve --all-operations
```

协议通过 stdin/stdout 传输，启动信息与错误写到 stderr。

### Streamable HTTP

```sh
$CLI serve --transport http --host 127.0.0.1 --port 8765
# 或简写：
$CLI serve --listen 127.0.0.1:8765

# 自定义 Bearer token / CORS：
$CLI serve --transport http --listen 127.0.0.1:8765 \
  --http-token "$(openssl rand -hex 24)" \
  --cors-origin http://localhost:3000
```

- 端点路径固定为 `/mcp`。
- 未通过 `--http-token`/`WPS_MCP_HTTP_TOKEN` 设置 token 时，启动时随机生成并打印到 stderr（每行 `Authorization: Bearer <token>`）。
- 所有会话共享同一个 `WpsClient` 与 token store。
- `--host 127.0.0.1` 为默认值；暴露公网时请置于 TLS 反向代理之后。

### 传输选项

| 选项 | 适用 | 说明 |
| --- | --- | --- |
| `--transport stdio\|http` | 通用 | 默认 `stdio`；提供 `--listen` 且未指定 transport 时默认 `http` |
| `--host HOST` / `--port PORT` | HTTP | 默认 `127.0.0.1:8765` |
| `--listen HOST:PORT` | HTTP | 解析为 host + port（IPv6 使用最后冒号分隔） |
| `--http-token TOKEN` | HTTP | 固定 Bearer Token |
| `--cors-origin ORIGIN` | HTTP | 允许跨域来源，并处理 `OPTIONS` |
| `--domains a,b` | 通用 | 只暴露指定域（`calendar`、`im`、`user`、`mail`、`drive`、`dbsheet`、`meeting`、`airpage`、`airsheet`）的 curated 工具；4 个通用工具始终保留 |
| `--all-operations` | 通用 | 额外注册 835 个逐操作工具（`wps_<operationName>`，共 959 个） |

## 接入 MCP 客户端

### Claude Code

```sh
claude mcp add --scope user wps365 -- \
  node /path/to/wps365-sdk/packages/wps-mcp/dist/cli.js serve
```

### omp

```sh
o2ctl mcp mount wps365 -- \
  node /path/to/wps365-sdk/packages/wps-mcp/dist/cli.js serve
```

### 通用 JSON（Cursor / Claude Desktop 等）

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

### 连接 HTTP 服务

```json
{
  "mcpServers": {
    "wps365": {
      "type": "http",
      "url": "http://127.0.0.1:8765/mcp",
      "headers": {
        "Authorization": "Bearer <token>"
      }
    }
  }
}
```

手动验证（Streamable HTTP，JSON 响应模式）：

```sh
TOKEN=...; URL=http://127.0.0.1:8765/mcp
H=(-H "Content-Type: application/json" -H "Accept: application/json, text/event-stream" -H "Authorization: Bearer $TOKEN")

# 1) initialize（响应头返回 mcp-session-id）
curl -i -s "${H[@]}" -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"curl","version":"1"}}}' $URL

# 2) notifications/initialized（携带 Mcp-Session-Id）
SID=<返回的 mcp-session-id>
curl -s "${H[@]}" -H "Mcp-Session-Id: $SID" \
  -d '{"jsonrpc":"2.0","method":"notifications/initialized"}' $URL

# 3) tools/list 与 tools/call
curl -s "${H[@]}" -H "Mcp-Session-Id: $SID" \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}' $URL
curl -s "${H[@]}" -H "Mcp-Session-Id: $SID" \
  -d '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"calendar_list","arguments":{"page-size":5}}}' $URL
```

## 工具参考

### Curated 工具（120 个）

命名规则：命令 ID 的非字母数字字符（`.`、`-`）替换为下划线。例如：

| CLI 命令 | MCP 工具名 | SDK 调用 |
| --- | --- | --- |
| `calendar list` | `calendar_list` | `client.curated.calendar.list(...)` |
| `calendar event create` | `calendar_event_create` | `client.curated.calendar.event.create(...)` |
| `calendar event-room add` | `calendar_event_room_add` | `client.curated['calendar']['event-room'].add(...)` |
| `im message send` | `im_message_send` | `client.curated.im.message.send(...)` |
| `drive file batch-copy` | `drive_file_batch_copy` | `client.curated.drive.file['batch-copy'](...)` |
| `user get` | `user_get` | `client.curated.user.get(...)` |

域分布（完整 120 条命令 ID 见 [SDK README 附录](../wps-sdk/README.md#完整-curated-命令目录120)）：

| 域 | 工具数 | 域 | 工具数 |
| --- | ---: | --- | ---: |
| `calendar` | 25 | `drive` | 23 |
| `im` | 15 | `dbsheet` | 14 |
| `meeting` | 13 | `airpage` | 9 |
| `airsheet` | 8 | `mail` | 8 |
| `user` | 5 | 合计 | **120** |

输入参数约定：

- 与 CLI 相同：位置参数用参数名（`calendar-id`、`identifier`），flag 用 flag 名（`page-size`、`with-dept`、`status`）；
- 字符串数组可传数组或逗号分隔字符串（按各 flag 类型归一化）；整数/布尔按类型接收；
- 必填参数在 `inputSchema.required` 中声明；描述包含 `(必填)`、默认值与 dispatch 可选值；
- 额外支持 `token_type: "delegated" | "app"` 指定本次身份；
- 未知参数不会被校验拒绝（JSON Schema `additionalProperties: false` 仅用于描述，实际由 SDK 忽略多余键）。

工具描述包含中文摘要、CLI 等价用法（`等价 CLI：wps365-cli calendar event create <calendar-id> --start ... --end ...`）以及对应域的 `--help` 提示。

调用示例（Agent）：

```json
{
  "name": "calendar_event_create",
  "arguments": {
    "calendar-id": "primary",
    "name": "周会",
    "start": "2026-01-15T14:30:00+08:00",
    "end": "2026-01-15T15:30:00+08:00",
    "reminders": "30,10"
  }
}
```

等价请求体：`{ "summary": "周会", "start_time": { "datetime": "..." }, "end_time": { "datetime": "..." }, "reminders": [{ "minutes": 30 }, { "minutes": 10 }] }`。

### 通用工具（4 个，始终可用）

#### `wps_search_operations`

全文搜索内置 OpenAPI 规范中的全部 835 个操作。匹配字段：操作名、方法、路径、请求/响应 schema 名、scope、参数名；`query` 拆分为空格分隔 token，全部命中才匹配。

```json
{
  "query": "events create",
  "method": "POST",
  "limit": 20,
  "offset": 0
}
```

返回（`items` 为精简元数据）：

```json
{
  "total": 12,
  "offset": 0,
  "limit": 20,
  "nextOffset": null,
  "items": [
    {
      "name": "postCalendarsByCalendarIdEventsCreate",
      "method": "POST",
      "path": "/v7/calendars/{calendar_id}/events/create",
      "requestSchema": "create_event_req_body",
      "responseSchema": "create_event_resp_body",
      "streaming": false,
      "pathParams": [{ "name": "calendar_id", "type": "string", "required": true }],
      "queryParams": [],
      "headerParams": [{ "name": "X-Kso-Id-Type", "type": "string", "required": false }]
    }
  ]
}
```

参数：`query?`（留空列出全部）、`method?`（`GET`/`POST`/`DELETE`）、`limit`（限制在 1–256，默认 20）、`offset`（≥ 0，默认 0；传上一页的 `nextOffset` 翻页）。

#### `wps_describe_operation`

查看操作定义，返回 `operation`、`request`、`response` 三个字段；`request`/`response` 含 `name`、`schema` 与递归收集的 `definitions`。

```json
{ "name": "postCalendarsByCalendarIdEventsCreate" }
```

或：

```json
{ "method": "POST", "path": "/v7/calendars/{calendar_id}/events/create" }
```

可选 `include_definitions`（默认 `true`）关闭 definitions 以缩小响应。

#### `wps_api_call`

直接调用任意 OpenAPI 操作（路径会先与内置规范匹配；未知路径返回错误，不发出 HTTP 请求）。

```json
{
  "method": "POST",
  "path": "/v7/users/by_emails",
  "body": { "emails": ["alice@example.com"] },
  "token_type": "delegated"
}
```

支持 `path_params`（模板变量值）、`query`（数组重复键）、`headers`（如 `X-Kso-Id-Type`）、`body`。`path` 可写模板（配合 `path_params`）或具体路径（自动匹配模板）。

#### `wps_auth_status`

无参数；返回与 SDK `client.authStatus()` 相同结构（模式、端点、凭证是否配置、delegated token 是否可用/过期/可刷新、过期时间与 scope；不包含 secret 或 token 明文）。

### 逐操作工具（`--all-operations`）

启用后为 835 个操作各注册一个工具，名称为 `wps_<operationName>`（例如 `wps_getCalendars`、`wps_postCalendarsByCalendarIdEventsCreate`），参数：

- `path`：路径参数对象（按该操作声明生成 required/type）
- `query`：查询参数对象
- `headers`：头参数对象
- `body`：请求体（有请求 schema 时类型为 object；若操作同时支持 `multipart/form-data` 则在描述中说明）
- `token_type`：可选身份覆盖

工具描述包含 `METHOD path`、请求/响应 schema 名、curated scope，以及“用 `wps_describe_operation` 查看完整字段”的提示。

## Streamable HTTP 协议细节

实现基于官方 `@modelcontextprotocol/sdk` 的 `StreamableHTTPServerTransport`（`enableJsonResponse: true`），并维护会话映射：

| 项目 | 行为 |
| --- | --- |
| 端点 | `http://<host>:<port>/mcp` |
| 未匹配路径 | `404 {"error":"not found","hint":"POST /mcp"}` |
| 鉴权失败 / 缺少 Bearer | `401 {"error":"unauthorized","hint":"Authorization: Bearer <token>"}` + `WWW-Authenticate: Bearer` |
| 请求体上限 | 8 MiB（超出 → 400） |
| 非法 JSON | `400` JSON-RPC `-32700` |
| `POST` 无 `Mcp-Session-Id` | 必须是 `initialize`（或包含 initialize 的批量）；否则 `400 Bad Request: No valid session ID provided` |
| `POST` 有未知/失效 `Mcp-Session-Id` | `404 Session not found` |
| 新 `initialize` | 生成 UUID 会话，响应头返回 `Mcp-Session-Id` |
| 已有会话的 `POST` | 交给对应 transport 处理（tools/list、tools/call、通知、GET/DELETE 等） |
| `GET` | 需有效会话；用于服务端事件流（SSE） |
| `DELETE` | 需有效会话；关闭并移除会话 |
| 其他方法 | `405 Method not allowed.` + `Allow: POST, GET, DELETE, OPTIONS` |
| CORS 头 | 设置 `Access-Control-Allow-Origin`、`Allow-Headers: Content-Type, Authorization, Mcp-Session-Id, MCP-Protocol-Version`、`Allow-Methods: POST, GET, DELETE, OPTIONS`、`Expose-Headers: Mcp-Session-Id` |
| 会话关闭 | transport `onclose` 时删除会话并关闭对应 MCP server；HTTP server 关闭时清理所有会话 |

每个会话创建独立的 MCP server 实例，但共享同一个 `WpsClient`、凭据与 token store。请求头 `Accept` 应包含 `application/json, text/event-stream`。

## CLI 参考

入口：`packages/wps-mcp/dist/cli.js`（package.json `bin` 名称为 `wps-mcp`）。版本 `0.1.0`。

```text
wps-mcp --help | --version

wps-mcp serve [options]
    --transport stdio|http
    --host HOST --port PORT
    --listen HOST:PORT
    --http-token TOKEN
    --cors-origin ORIGIN
    --domains a,b
    --all-operations

wps-mcp login [options]
    --device                    设备码流程（默认）
    --scopes a,b,c              请求 scope
    --no-browser                不尝试打开浏览器
    --client-id ID --client-secret SECRET   一次性覆盖凭证

wps-mcp logout
wps-mcp status

wps-mcp config path
wps-mcp config get
wps-mcp config set [options]
    --client-id --client-secret --api-base --auth-url --token-url
    --device-auth-url --redirect-uri --mode auto|delegated|app
    # 传入空字符串 "" 删除已保存字段

wps-mcp tools [--domains a,b] [--all-operations] [--json]
```

- `status` 输出 JSON，包含从 `wps365-cli` 复用的非敏感字段（`cli_config_reused`）及配置文件路径。
- `config get` 输出 `{ config_file, file (clientSecret 显示为 "***"), cli_config_reused, effective: <authStatus> }`。
- `config path` 输出 `{ config_dir, config_file, token_file, cli_config_file }`。
- `tools` 每行输出一个工具名；`--json` 输出 MCP `Tool[]`（含 `description` 与 `inputSchema`）；过滤参数与 `serve` 相同。
- 所有参数解析支持 `--flag value` 与 `--flag=value`；未知选项报错。

退出行为：参数/配置/认证错误输出 `wps-mcp: <message>` 到 stderr 并以退出码 1 结束。`serve` 在收到 `SIGINT`/`SIGTERM` 时优雅关闭。

## 响应与错误语义

- 工具成功：MCP `CallToolResult` 为 `{ content: [{ type: "text", text: <pretty JSON> }] }`（字符串结果原样返回；`undefined` 返回 `"null"`）。
- 上游/校验错误：返回 `{ isError: true, content: [{ type: "text", text: "<错误消息>" }] }`，而不是 JSON-RPC 错误，便于模型读取并重试。典型消息：
  - `missing required argument(s) for calendar.event.create: name, start, end`
  - `invalid --format "exe" for airpage.export.create; expected one of docx, pdf, json`
  - `api request failed with status 401: {"code":40100001,"msg":"token invalid"}`
  - `no GET operation matched path "/v7/unknown"`
- 调用不存在的工具：抛 JSON-RPC `InvalidParams`（`tool '<name>' not found: tool not found`）。

## 测试

```sh
pnpm --filter @wps365/mcp build
cd packages/wps-mcp && ../../node_modules/.bin/vitest run
```

当前 9 个测试：

- 工具目录：默认 124 个（120 curated + 4 通用）、命名与唯一性、与 CLI schema 对齐（properties/required/default/enum/类型、`token_type`）、`--domains` 过滤、`--all-operations`（959 个）；
- in-memory MCP 协议：`listTools`、curated 调用（`calendar_list` 默认分页、`calendar_event_create` 请求体）、`wps_search_operations`、`wps_describe_operation`、`wps_api_call`、`wps_auth_status`、上游错误 `isError`、未知工具错误、域过滤；
- Streamable HTTP：401 未授权、400 缺会话/无有效 initialize、404 失效会话、会话协商、`tools/list` 与 `tools/call`；
- CLI 端到端：`login --device` 落盘与 `status` 识别、stdio `serve` 客户端调用、`config set/get`（secret 脱敏）。

HTTP 上游均为本地 mock，不需要真实 WPS 凭证。

## 安全说明

- 不包含任何真实凭证；测试 token 为假值。
- `config.json`、`tokens.json` 以 0600 写入，配置目录 0700。
- `status`、`config get` 不会输出 `clientSecret` 或 token 明文（`clientSecret` 显示为 `***`）。
- 不读取 `wps365-cli` 的钥匙串/加密 token；仅复用其 `config.json` 的 `client_id`、`api_base`、`redirect_uri`。
- HTTP 传输默认仅监听 loopback 并要求 Bearer Token；请勿在公网明文暴露，使用 TLS 反代并保护 token。
- 请求体上限 8 MiB，避免超大 JSON 造成内存占用。

## 已知边界

- `wps-mcp` 的工具集随 `@wps365/sdk` 内置规范快照（`wps365-cli` 0.3.6）；官方 API 更新后需重新生成 SDK。
- 未实现 `wps365-cli` 的 `config init` 应用绑定、自更新、表格/jq 渲染等终端交互功能；应用凭证通过环境变量或 `wps-mcp config set` 提供。
- 真实调用需要可用的 WPS 365 应用凭证（`client_id`/`client_secret`）或用户 `WPS365_ACCESS_TOKEN`；本仓库测试全部基于本地 mock。
- HTTP 传输使用 SDK 的 `enableJsonResponse` 模式；需要 SSE 流式工具事件时请确认客户端兼容性。
- 包未发布到 npm，`@wps365/mcp` 通过 workspace 依赖 `@wps365/sdk`。

## 许可

MIT © kevonlee。见仓库根目录 [LICENSE](../../LICENSE)。
