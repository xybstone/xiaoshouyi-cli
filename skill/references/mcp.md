# MCP 接入指南

[项目首页](../../README.md) · [本机接入](#本机接入) · [局域网接入](#局域网接入) · [工具清单](#工具清单) · [运行与排查](#运行与排查)

CLI、stdio 和 HTTP 服务共用 CRM 认证。先按[快速开始](../../README.md#快速开始)验证账号能够读取数据，再把相同的凭据来源配置到 **MCP 服务进程**。图形客户端启动的进程可能没有继承终端的环境变量。

## 本机接入

### stdio

让客户端直接启动 `xsy-mcp`。支持 `mcpServers` 的客户端可使用以下配置。

```json
{
  "mcpServers": {
    "xsy-sales": {
      "command": "xsy-mcp",
      "args": []
    }
  }
}
```

从源码运行时，命令填 `node`，参数填构建后的 `dist/mcp-server.js` 绝对路径。仓库的 `.omp/mcp.json` 已登记 `xsy-sales` 入口，重载 MCP 后生效。

### Streamable HTTP

运行 `xsy-mcp-http`，或在构建后的仓库中运行 `npm run mcp:http`。默认监听 `127.0.0.1:3333`，本机访问默认无需服务令牌。

```json
{
  "mcpServers": {
    "xsy-sales": {
      "type": "http",
      "url": "http://127.0.0.1:3333/mcp"
    }
  }
}
```

先访问 `http://127.0.0.1:3333/health` 检查服务进程，再用客户端列出工具。调用 `tickets_search` 并传入 `{"size":1}` 可验证当前 CRM 身份的工单读取权限。

## 局域网接入

以下示例假设服务主机的局域网地址是 `192.168.1.20`。将地址换成实际值，并通过部署环境提供 `XSY_MCP_HTTP_TOKEN`。单个服务令牌至少需要 32 字节，和 CRM OAuth 令牌分开配置。

```sh
export XSY_MCP_HTTP_HOST=192.168.1.20
export XSY_MCP_HTTP_PORT=3333
export XSY_MCP_HTTP_ALLOWED_HOSTS=192.168.1.20:3333
xsy-mcp-http
```

客户端选择 **Streamable HTTP**，地址填 `http://192.168.1.20:3333/mcp`，请求头填 `Authorization: Bearer <服务令牌>`。若已设置证书和私钥，使用证书对应的主机名及 `https://` 地址。

| 环境变量 | 用途 |
| --- | --- |
| `XSY_MCP_HTTP_ALLOWED_HOSTS` | 非回环监听必填。列出客户端使用的域名或 IP 及端口，多项用逗号分隔 |
| `XSY_MCP_HTTP_ALLOWED_ORIGINS` | 浏览器跨域访问时，列出明确的来源，如 `https://app.example.com`。默认仅允许同源 |
| `XSY_MCP_TLS_CERT`、`XSY_MCP_TLS_KEY` | 同时设置 PEM 证书及私钥的文件路径即可启用 HTTPS |
| `XSY_MCP_HTTP_TOKEN` | 供一个或多个客户端共用的服务令牌 |
| `XSY_MCP_HTTP_CLIENTS` | 为各客户端独立配置令牌和工具权限，与 `XSY_MCP_HTTP_TOKEN` 二选一 |

### 为不同客户端分配工具

把 `XSY_MCP_HTTP_CLIENTS` 设为 JSON 数组。每项的 `name` 和 `token` 必须各自唯一。名称可用字母、数字、下划线和短横线，不能使用 `default`。令牌使用 32 至 256 个不含空格的可打印 ASCII 字符。下面的占位符需要替换。

```json
[
  {"name":"sales","token":"<销售客户端令牌>","tools":["sales_monthly_summary","sales_order_detail"]},
  {"name":"support","token":"<技服客户端令牌>","tools":["tickets_search","tickets_get","tickets_capabilities"]},
  {"name":"monitor","token":"<监控客户端令牌>","tools":["metrics","ready"]}
]
```

服务在列出和调用工具时都检查权限。同一进程仍共用 CRM 账号和工单账本。需要按 CRM 账号区分数据可见范围时，分别部署服务进程。

## 工具清单

### 销售和订单

| 工具 | 用途与常用参数 |
| --- | --- |
| `sales_order_detail` | 按唯一 `orderNo` 查订单、关联报价单及明细 |
| `sales_order_bom` | 按 `orderNo` 查报价行和 BOM 配置原文 |
| `sales_order_reconciliation` | 全量核对订单、订单明细和报价行金额，展示分页不改变核对范围 |
| `sales_hci_quote_details` | 分页查一体机订单及关联报价行，支持 `orderNo`、`offset`、`limit` |
| `sales_monthly_summary` | 按北京时间签约月汇总一体机订单。`start`、`end` 格式为 `YYYY-MM-DD`，含首尾两天，默认最近 24 个自然月含本月 |
| `sales_standard_pricebook` | 查价格表，支持 `priceBookId`、`productId`、`offset`、`limit`。ID 使用正整数字符串 |
| `sales_crm_object_metadata` | 按 `apiKey` 读取本地对象元数据。可用 `fields` 仅取 1 至 50 个字段的定义，需先[同步字段资料](crm/README.md) |
| `sales_crm_field_dictionary` | 读取当前账号的字段字典和分析说明。仅取人工维护的关键字典时传 `{"dictionaryOnly":true}` |

**分页。** `limit` 最多 100 条。订单明细按组使用 `lineOffset` 和 `lineLimit`，每组最多 1,000 条，也可能因响应大小提前分页。用该组的 `nextOffset` 续读。跨页一致性为 `best_effort`，月报发现总数变化、重复页或短页会中止汇总。

**销售口径。** 一体机明细和月报只统计国内业务事业部、金额非负且 `isCube__c=true` 的订单。`productsAmount` 是订单全部产品的数量合计，不能用来推算一体机台数。`XSY_QUOTE_BATCH_SIZE` 默认 20，设为 1 可关闭报价行批量 `IN` 查询。

**金额核对。** 按整数分比较 `order.amount`、`orderProduct.priceTotal` 和 `quoteLine.amountDomestic`，容差 1 分。超过两位有效小数时不自动舍入。订单重号、`lineItemCount` 缺失或不符、关联 ID 缺失或错配、权限不足或分页不完整时返回“无法核对”。可见金额及关联检查见 `reconciliation.coverage`。报价行仅核验可见范围。币种、税额和父子行计价需要结合租户规则判断。标准价格表用于参考，按 `priceBookId`、`XSY_STANDARD_PRICEBOOK_ID`、唯一名称“标准价格表”的顺序选择。

### 技服工单

| 用途 | 工具 |
| --- | --- |
| 检索、详情和引用解析 | `tickets_search`、`tickets_get`、`tickets_batch_get`、`tickets_reference_resolve` |
| 动作能力、流程和时间线 | `tickets_capabilities`、`tickets_workflow`、`tickets_timeline` |
| 独立服务报告预检 | `tickets_service_report_preflight` |
| 准备计划、读取或核对操作 | `tickets_prepare`、`tickets_operation_get` |
| 下载附件及核对上传文件 | `tickets_attachment_download`、`tickets_attachment_download_uploaded` |
| 需宿主签名的执行和人工核对 | `tickets_execute`、`tickets_operation_review` |

默认的 12 个工单工具不写 CRM。准备计划、回查和下载可能写入本地私有文件。通过 `XSY_TICKET_CONTRACTS` 加载已核验的动作契约，`XSY_TICKET_STATE_DIR` 指定操作账本目录。

已有工单 ID 时可用 [tickets_batch_get](tickets/README.md#批量读取) 一次读取至多 100 张工单。独立客户端需在 `tools` 授权列表里加入该工具。

使用 `XSY_NEOCRM_PROJECT` 时，可为常驻 HTTP 或 stdio 服务设置 `XSY_MCP_PREWARM=1`。默认关闭。启用后，服务在后台核验 NeoCRM 身份。单一默认调用方还会预取 `fieldJob` 字段定义。配置独立客户端或关闭字段缓存时仅预热身份。初始化和工具发现无需等待预热，过早到达的第一次查询仍可能等待认证完成。

最近两分钟内有成功使用 NeoCRM 会话的请求时，服务会在原有的 30 秒凭据复查及 60 秒在线身份核验期限前提前检查。后台检查不会自行延长活跃窗口。长时间空闲后的首次查询可能需要重新核验。预热失败可通过已授权的 `/ready` 或实际查询排查。`/metrics` 的 `authMs` 与 `upstreamMs` 只统计调用期间的耗时，后台预热另计。

常驻 HTTP 和 stdio 服务在 `tickets_search`、`tickets_get`、`tickets_batch_get`、`tickets_timeline` 和 `tickets_workflow` 之间复用 `fieldJob` 字段定义。默认 30 秒，按调用方、环境、租户、账号和凭据隔离，最多保留 32 个调用方。`XSY_TICKET_METADATA_TTL_MS` 可设为 0 关闭，最大 300000 毫秒。`tickets_capabilities` 传 `{"refresh":true}` 会清除当前调用方的条目。业务记录、工作流权限、写入准备和执行、操作回查均不使用跨请求缓存。

`tickets_execute` 需要 `XSY_TICKET_WRITES=1` 和至少 32 字节的 `XSY_TICKET_APPROVAL_SECRET`。`tickets_operation_review` 需要相同的密钥和独立的人工核对授权。可信宿主还需实现用户确认和签名流程，详见[宿主确认协议](tickets/README.md#mcp宿主确认)。

## 运行与排查

| 现象 | 检查方法 |
| --- | --- |
| HTTP 401 | 核对服务令牌及 `Authorization: Bearer …` 请求头 |
| HTTP 403 | 核对 Host、浏览器 Origin 和客户端的 `tools` 名单 |
| 打开 `/mcp` 显示 405 | 用 Streamable HTTP 客户端向 `/mcp` 发送 POST。响应可以是 SSE 流，服务不分配会话 ID，不提供 `/sse`、独立 GET 事件流或 DELETE |
| `/health` 正常但查询失败 | 核对服务进程使用的 CRM 身份、对象权限和动作契约。`/health` 仅检查进程是否响应 |
| 工具列表里没有写入工具 | 核对客户端权限、写入开关和签名密钥，修改配置后重启服务 |

`GET /ready` 需要服务令牌，即使监听回环地址也需配置 Bearer 认证。独立客户端还需 `ready` 权限。该接口最多查询一条 `fieldJob` 的 ID，返回认证和工单读取结果，不返回记录。请求总时限为 5 秒，同一进程中的并发探测会合并，成功和失败都缓存 10 秒。`checkedAt` 是探测时间，`cached` 标记缓存命中。HTTP 200 表示工单读取成功，503 时检查 `code`、`checks.authentication` 和 `checks.read`。其他对象、字典和写权限需要单独验证。`/health` 不访问 CRM。

NeoCRM 适配器支持文件和有效期检查时，已核验会话最多复用 30 秒。每次读取都会检查文件权限、版本与有效期。`FORBIDDEN` 表示权限拒绝，`AUTH_REQUIRED` 表示需要登录，`NETWORK_ERROR` 和 `REQUEST_TIMEOUT` 表示连接失败或超时，`AUTH_SCOPE_CHANGED` 表示身份或环境变化。认证上下文首次创建失败后，后续调用可以自动重试初始化。

`GET /metrics` 使用与 `/health` 相同的令牌认证。独立客户端还需在 `tools` 中包含 `metrics`。`global` 和 `tools[工具名]` 按最近 256 次已结束调用计算 `p50Ms`、`p95Ms`、`p99Ms`，含失败及结果编码耗时。`sampleCount` 为当前窗口实际样本数，`calls` 为进程累计开始次数。`global` 排除就绪探测和嵌套请求，小样本的 P99 可能就是最慢一次。

各工具累计请求次数、排队时间、上游耗时、限流、重试、页数和行数。`metadataHits`、`metadataMisses`、`metadataJoined` 分别记录字段定义命中、发起加载、加入在途加载的次数。`rejected` 统计入口繁忙拒绝，`errors` 按有限错误码统计，`failures` 包括结果编码、响应超限和入口拒绝。`authChecks`、`authCacheHits`、`authMs` 记录 NeoCRM 认证读取，`upstreamMs` 记录业务传输，`serializationMs` 和 `responseBytes` 记录结果编码耗时和成功返回的字节数。合并月报的实际请求计入 `sales_monthly_summary.upstream`。未决工单只统计本进程观察到的最近状态及持续时间，最多 1 万项。独立客户端默认记录调用审计，共用令牌可设置 `XSY_MCP_AUDIT=1` 开启。

| 设置 | 默认值 | 用途 |
| --- | ---: | --- |
| `XSY_MCP_TOOL_TIMEOUT_MS` | 120000 | 工具读取总时限，单位毫秒 |
| `XSY_MCP_MAX_CALLS` | 32 | 独立执行任务上限。批量任务最多使用上限减 2 的名额，最少可执行 1 个 |
| `XSY_MCP_MAX_SUBSCRIBERS` | 128 | 同时等待月报的调用总数，包含身份解析。按账号、客户端、参数和北京时间日期合并相同月报 |
| `XSY_MAX_CONCURRENCY` | 8 | CRM 并发请求上限，默认给交互操作保留两个位置 |
| `XSY_MAX_QUEUE` | 128 | CRM 请求等待队列上限 |
| `XSY_MCP_MAX_RESULT_BYTES` | 8388608 | 只读工具的 JSON 返回大小上限，单位字节 |

只读请求遇 401 最多刷新一次。遇 429、502、503、504 最多退避重试两次，`Retry-After` 超过 5 秒时直接返回失败。调用取消后会停止后续读取和未发出的排队写入。已提交的写入继续记录结果，服务不会自动重放业务写入。
