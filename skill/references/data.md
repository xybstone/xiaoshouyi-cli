# 本地数据指南

[项目首页](../../README.md) · [同步业务记录](#同步业务记录) · [本地销售分析](#本地销售分析) · [工单统计](#工单统计)

`xsy data sync` 从 CRM 读取业务记录并保存到本机 SQLite 数据库。只需要查看对象字段、枚举和关联关系时，使用 [`xsy crm sync`](crm/README.md)。

## 同步业务记录

使用 Node.js 22.13 或更高版本，先完成 [CRM 认证](../../README.md#快速开始)。每个账号有独立的数据目录，默认数据库路径为 `~/.config/xiaoshouyi-cli/data/<账号摘要>/warehouse.sqlite`。可设置 `XSY_DATA_DIR` 更改根目录。

### 首次同步

先用 `xsy describe order` 等命令核对各对象的更新时间字段，再用样本确认单位。默认 `--time-field updatedAt --time-unit ms`。如果不同对象字段或单位不同，请按对象分别同步，例如 `xsy data sync order --time-field updatedAt --time-unit s`。`--time-unit` 仅对更新时间生效。水位和回看窗口始终使用毫秒，秒级源的窗口边界向下对齐到整秒。

每次同步会先探测一条可能异常的记录，检查时间为空或超出 1980 年至 2100 年之间的范围（UTC，含起点，不含终点）。探测请求失败、时间单位不符、返回的更新时间有小数或缺少字段时，保留之前的快照与水位。空表也会在下次同步时重新检查。

```sh
xsy data sync          # 依次同步 order、orderProduct、quote、quoteLine
xsy data status        # 查看账号数据库路径、已发布快照和未完成的任务
```

**旧版升级** 需要联网用 `xsy data sync --full` 重新同步销售对象，工单另用 `xsy data sync fieldJob --full`。自定义字段或单位需一并传入。新快照包含账号绑定、更新时间单位、订单声明明细数 `lineItemCount`、报价主单 ID 和查询索引。

可用 `xsy data sync order` 单独更新订单。同步其他对象时，使用 `--columns` 指定需要读取的字段，例如 `xsy data sync account --columns accountName,createdAt`。程序会自动加入 ID 和更新时间字段。

### 增量、续传与全量核对

| 场景 | 操作 |
| --- | --- |
| 日常增量更新 | 重复执行 `xsy data sync`，默认回看上次同步结束前 5 分钟的记录，按 ID 合并更正和退款 |
| 延长回看窗口 | `xsy data sync order --overlap-ms 600000` 将订单回看窗口改为 10 分钟 |
| 网络中断 | 用相同对象和字段重新执行增量命令，从最近保存的游标继续。续传时不要加 `--full` |
| 字段变化、续传时记录总数变化 | 用 `xsy data sync order --full` 从头重建指定对象。自定义字段时同时传入新的 `--columns` |
| 记录删除或账号可见范围收缩 | 对受影响的对象执行 `--full`，用当前可见数据替换旧快照 |

每个对象按固定的更新时间窗口和递增 ID 读取。每页数据和游标一起保存，整次读取通过校验后才发布该对象的新快照。中途失败时，分析仍可使用上次已发布的数据。各对象独立更新，跨表分析前请查看各自的 `watermark`，确认数据时间符合要求。

`rowsInWindow` 是本次窗口读取的总行数，包含中断前已经读取的页。增量同步只暂存新增和变动的记录，`rowsChanged` 表示实际新增或更新的行数。全量重建时它是新快照行数。`data status` 直接读取发布时一并保存的行数，旧快照没有该值时才扫描记录。

## 维护期间离线读取

```sh
xsy data status --offline
xsy data analyze --offline
xsy data analyze --offline --bom "$ORDER_NO"
xsy data ticket-summary --offline
```

`--offline` 只读当前凭据对应的私有快照。NeoCRM 只在原隔离库读取本地身份，普通登录读取本机保存的账号，静态令牌按原令牌和 API 环境匹配。登录记录缺失、目录权限异常或快照归属不符时停止。在线失败不会自动转入离线模式，`data sync` 不支持离线。

`authorization=local_only_not_revalidated` 表示本次没有联网复核权限。`published` 是本机上次发布时间，`watermark` 或 `watermarks` 是各对象的读取上界。维护期间的数据可能已经滞后，权限收缩或删除需在恢复后全量重建。

## 本地销售分析

在项目根目录安装可选的 Python 依赖。`data sync`、`data status` 和工单统计只需要 Node.js。

```sh
python3 -m venv .venv
source .venv/bin/activate
python3 -m pip install -r scripts/requirements-analysis.txt
```

如需在未激活虚拟环境的终端里运行，可设置 `export XSY_PYTHON="$PWD/.venv/bin/python"`。全局安装的用户可将安装命令中的依赖文件路径替换为 `"$(npm root -g)/xiaoshouyi-cli/scripts/requirements-analysis.txt"`。

```sh
xsy data analyze                    # 月报和金额核对，依赖订单、订单产品、报价主单和报价行
xsy data analyze --bom "$ORDER_NO"   # 指定订单的配置原文与组件分类，依赖订单和报价行
```

| 分析 | 取数范围 | 如何解读 |
| --- | --- | --- |
| 本地 `data analyze` | 已同步的全部订单，含负数 | 按北京时间的签约月份合计合同金额。日期或金额无效时，`monthly` 为 `null`，先检查 `invalidOrders` |
| 在线 `sales_monthly_summary` | 国内业务事业部、非负金额、`isCube__c=true` 的订单 | 默认最近 24 个自然月含本月。与本地月报比较时需先统一范围 |

`signDate__c` 必须是 1980 年初至 2100 年初之间的整数毫秒值（UTC，含起点，不含终点）。混入秒值和小数日期会计入 `invalidOrders`，不输出完整月报。

`comparison.incomplete` 表示证据不足，`incompleteReasons` 按每笔订单的首个原因计数。缺少订单明细数、条数不符、未关联报价、报价主单不可见或明细无效时都不能判定金额一致。`unlinked` 显示无法归属的明细数量。由于没有可靠的报价总行数字段，存在无法归属的报价行时，其他金额匹配的订单也会保守标记为待核对。缺少整个 `quote` 快照时可继续查看月报，需补齐快照才能核对。报价仅覆盖当前账号已同步的可见行。

单笔 BOM 直接用 SQLite 索引查订单号和报价引用，检查重号，最多返回 1,000 行。旧库在线读取仍可用 SQL 筛选，需全量重建才能使用索引。批量分析时，Polars 每批读取 1 万条记录。DuckDB 分别汇总订单产品和报价行再关联，避免多表连接造成重复计价。核对容差为 1 分，不自动换汇、调整税额或推算确收。BOM 保留配置原文，不按整机金额推算组件单价。

`cache` 按对象显示 `published`、`hit` 或 `temporary`。列式缓存只保留核对所需字段，按快照版本和字段配置校验。签约月报与对账共用这些列。写入新快照时会淘汰旧缓存，增量回看内容未变化时保留缓存。`cacheCleanupPending=true` 表示旧缓存清理失败，需检查本地目录权限。离线模式只复用有效缓存，缺失或损坏时在临时目录计算。

`reportCache` 表示月报和对账汇总的复用情况。账号私有目录内的 `reconciliation.json` 只保存汇总结果、校验值和版本信息。命中时直接返回汇总，各对象标为 `hit`，发布时间、水位和授权状态仍按本次读取返回。任一参与对象的快照版本、字段配置或分析口径版本变化，都需要重新核算。离线模式不写入缓存。单笔 BOM 仍按订单号单独查询。

## 工单统计

```sh
xsy data sync fieldJob
xsy data ticket-summary
```

`groups` 按业务类型、状态、阶段展示数量。要区分已解决、已关闭、已作废和流程已结束，需要提供本租户确认过的映射。没有匹配规则的组合计入 `unknown`，不会自动计入未闭环。

将规则保存为 `ticket-rules.json`。以下仅演示格式，实际值应来自本租户的业务类型和流程设置。

```json
[
  {
    "entityType": "示例类型ID",
    "status": "9",
    "stage": "4",
    "business": "resolved",
    "workflow": "unknown"
  }
]
```

`business` 可选 `open`、`resolved`、`closed`、`void`、`unknown`。`workflow` 可选 `active`、`ended`、`unknown`。同一组 `entityType`、`status`、`stage` 只能配置一次。

```sh
xsy data ticket-summary --rules ./ticket-rules.json
```

本地统计按规则推断流程状态。要核实某张工单的当前任务，请运行 `xsy ticket workflow "$TICKET_ID" --include-submit-chooser`。
