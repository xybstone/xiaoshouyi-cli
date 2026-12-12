# xiaoshouyi-cli

在终端里查询销售易 CRM、跟进商机、处理技服工单，也可以通过 MCP 让 AI 客户端查询订单、核对金额和分析报价。

[快速开始](#快速开始) · [命令速查](#命令速查) · [技服工单](#技服工单) · [接入 MCP](#接入-mcp) · [数据同步与分析](#数据同步与分析) · [开发与测试](#开发与测试)

## 快速开始

需要 Node.js 22 或更高版本。本地数据同步和分析需要 Node.js 22.13 或更高版本。

### 1. 安装

安装 npm 已发布的版本并查看版本号。

```sh
npm install -g xiaoshouyi-cli
xsy --version
```

如果需要当前仓库的全部功能，在仓库根目录构建并链接本地版本。旧版 `0.4.1` 不包含工单和 Streamable HTTP 入口。

```sh
npm ci
npm run build
npm link
xsy --help
```

### 2. 选择一种认证方式

| 使用场景 | 操作 |
| --- | --- |
| 首次登录 | 运行 `xsy auth login`，按提示输入应用凭据、账号、密码和安全令牌 |
| 已有 NeoCRM 登录态 | 设置 `XSY_NEOCRM_PROJECT` 为已登录的 NeoCRM CLI 项目绝对路径，参见[复用登录态](skill/references/tickets/README.md#复用现有-neocrm-登录态进行只读测试) |
| 脚本或 CI | 通过环境变量 `XSY_ACCESS_TOKEN` 提供访问令牌，过期后需更新 |

CLI 和 MCP 都会读取启动目录的 `.env`，已有环境变量优先。`XSY_NEOCRM_PROJECT` 与 `XSY_ACCESS_TOKEN` 互斥。

### 3. 验证读取权限

```sh
xsy account list --size 5 --fields id,accountName --format table
```

命令会显示当前账号可见的最多 5 个客户。若提示无权读取客户，请换用已授权的对象验证，例如 `xsy opportunity list --size 5`。

<details>
<summary>登录失败、令牌过期或缺少 CRM Cookie 时如何处理？</summary>

- 本地登录可先用 `xsy auth status` 检查，必要时重新运行 `xsy auth login`。
- 复用 NeoCRM 登录态时，在原项目中续期。使用静态令牌时，更新 `XSY_ACCESS_TOKEN` 并重启相关 MCP 服务。
- 部分网页接口需要 CRM Cookie。使用本地账号且已保存登录凭据时，可运行 `xsy auth crm-cookie --auto`。仅使用 OAuth 时，这些接口可能不可用。

</details>

## 命令速查

| 想做什么 | 命令 |
| --- | --- |
| 按名称前缀搜索客户 | `xsy account search "示例"` |
| 分页查看商机 | `xsy opportunity list --page 1 --size 20` |
| 查商机跟进记录 | `xsy visit list "$OPPORTUNITY_ID" --object opportunity` |
| 查待审批事项 | `xsy approval list --status 0` |
| 查看对象和字段 | `xsy meta ls`、`xsy describe account` |
| 执行 SQL 查询 | `xsy query "select id,accountName from account limit 0,10"` |
| 预览创建客户 | `xsy account create --dry-run --data '{"accountName":"示例客户"}'` |
| 列出已注册命令 | `xsy schema` |

普通命令默认输出 JSON。用 `--fields` 选择字段，用 `--format table` 查看表格。业务失败时退出码非零。更多示例见[命令参考](skill/references/commands.md)、[对象 API Key](skill/references/api-keys.md) 和 [SQL 指南](skill/references/sql-guide.md)。

## 技服工单

技服工单对应 `fieldJob`。先查工单，再查看该单当前可执行的动作和流程任务。

```sh
xsy ticket search --size 10
xsy ticket get "$TICKET_ID" --include-context
xsy --fields id,status,priority ticket batch-get "$TICKET_ID,$OTHER_TICKET_ID"
xsy ticket capabilities "$TICKET_ID" --refresh
xsy ticket workflow "$TICKET_ID" --include-submit-chooser
```

频繁用 NeoCRM 登录态查询工单时，先运行一次 `xsy session start`。在 Linux 或 macOS 上，新开的 CLI 进程会复用该用户的本机只读会话，工单数据仍实时获取。用 `xsy session status` 查看进程，`xsy session stop` 结束会话。详见[连续查询与耗时诊断](skill/references/tickets/README.md#连续查询与耗时诊断)。

工单写入统一使用 `ticket prepare` 生成计划，核对目标、字段和指纹后再用 `ticket execute` 提交。通用的 `create`、`update`、`delete` 会拒绝写入 `fieldJob`。创建已内置，其他动作取决于账号权限、业务类型和已加载的契约。

**提交结果不确定时，请先回查原操作**，运行 `xsy ticket operation "$OPERATION_ID" --reconcile`。执行退出码 `0` 表示回读通过，`1` 表示拒绝或未落地，`2` 表示结果未知，`3` 表示仍待核验。

[批量读取](skill/references/tickets/README.md#批量读取) · [工单创建与执行](skill/references/tickets/README.md#cli-创建) · [契约配置](skill/references/tickets/README.md#契约配置) · [复用 MCP 会话验收](docs/ticket-acceptance-session.md) · [真实验收范围](docs/fieldjob-gap-verification-2026-11-27.md)

## 接入 MCP

| 连接方式 | 启动方式 | 客户端配置 |
| --- | --- | --- |
| 本机 stdio | 由客户端启动 | 命令填 `xsy-mcp` |
| 本机 Streamable HTTP | 运行 `xsy-mcp-http` | URL 填 `http://127.0.0.1:3333/mcp` |
| 局域网 Streamable HTTP | [配置监听地址和访问令牌](skill/references/mcp.md#局域网接入) | 使用服务端地址和 Bearer 令牌 |

HTTP 服务的 `/health` 检查进程，配置服务令牌后可用 `/ready` 验证 CRM 工单读取。默认不写入 CRM。连接后可调用 `tickets_capabilities` 检查工具，再用 `tickets_search` 验证 CRM 读取。订单、报价、月报、工单工具和写入授权见 [MCP 接入指南](skill/references/mcp.md)。

## 数据同步与分析

| 目标 | 从这里开始 |
| --- | --- |
| 同步对象字段、枚举和关联关系 | `xsy crm sync`，详见[字段资料与旧缓存迁移](skill/references/crm/README.md) |
| 下载订单、订单产品、报价和报价行 | `xsy data sync`，用 `xsy data status` 查看同步进度 |
| 维护期间查看已有快照 | `xsy data status --offline`、`xsy data analyze --offline` |
| 统计工单状态和阶段 | `xsy data sync fieldJob` 后运行 `xsy data ticket-summary` |
| 在本地分析销售额、对账和 BOM | [安装 Python 分析依赖](skill/references/data.md#本地销售分析) 后运行 `xsy data analyze` |

首次同步前核对各对象的更新时间字段和单位。默认毫秒，秒级字段用 `--time-unit s`。升级旧快照需联网执行一次 `xsy data sync --full`。增量同步、断点续传、全量核对和工单分类规则见[本地数据指南](skill/references/data.md)。

## 开发与测试

```sh
npm run check            # 类型检查、Vitest、构建和 CLI/MCP 冒烟测试
npm run benchmark:sales  # 用合成订单复测月报性能
npm run test:analysis    # 在已安装分析依赖的 Python 环境中运行
```

开发时用 `npm run dev` 监听源码变化并自动构建。从源码升级后，运行 `npm run build` 并重启使用该构建的 MCP 服务。工单开发可参考[开发与测试指南](docs/fieldjob-development-handoff.md)和[首次实测记录](docs/fieldjob-live-verification-2026-11-27.md)。

## 许可

仓库的 [LICENSE](LICENSE) 为 MIT，当前 [package.json](package.json) 的 `license` 字段标记为 `UNLICENSED`。
