# 本地数据指南

[项目首页](../../README.md) · [同步业务记录](#同步业务记录) · [本地销售分析](#本地销售分析) · [工单统计](#工单统计)

`xsy data sync` 从 CRM 读取业务记录并保存到本机 SQLite 数据库。只需要查看对象字段、枚举和关联关系时，使用 [`xsy crm sync`](crm/README.md)。

## 同步业务记录

使用 Node.js 22.13 或更高版本，先完成 [CRM 认证](../../README.md#快速开始)。每个账号有独立的数据目录，默认数据库路径为 `~/.config/xiaoshouyi-cli/data/<账号摘要>/warehouse.sqlite`。可设置 `XSY_DATA_DIR` 更改根目录。

### 首次同步

先用 `xsy describe order` 等命令检查目标对象是否提供以毫秒为单位的更新时间字段。默认使用 `updatedAt`。如果不同对象使用不同字段，请按对象分别同步，并用 `--time-field` 指定实际字段。

```sh
xsy data sync          # 依次同步 order、orderProduct、quoteLine
xsy data status        # 查看账号数据库路径、已发布快照和未完成的任务
```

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

## 本地销售分析

在项目根目录安装可选的 Python 依赖。`data sync`、`data status` 和工单统计只需要 Node.js。

```sh
python3 -m venv .venv
source .venv/bin/activate
python3 -m pip install -r scripts/requirements-analysis.txt
```

如需在未激活虚拟环境的终端里运行，可设置 `export XSY_PYTHON="$PWD/.venv/bin/python"`。全局安装的用户可将安装命令中的依赖文件路径替换为 `"$(npm root -g)/xiaoshouyi-cli/scripts/requirements-analysis.txt"`。

```sh
xsy data analyze                    # 月报和金额核对，依赖订单、订单产品、报价行
xsy data analyze --bom "$ORDER_NO"   # 指定订单的配置原文与组件分类，依赖订单和报价行
```

| 分析 | 取数范围 | 如何解读 |
| --- | --- | --- |
| 本地 `data analyze` | 已同步的全部订单，含负数 | 按北京时间的签约月份合计合同金额。日期或金额无效时，`monthly` 为 `null`，先检查 `invalidOrders` |
| 在线 `sales_monthly_summary` | 国内业务事业部、非负金额、`isCube__c=true` 的订单 | 默认最近 24 个自然月含本月。与本地月报比较时需先统一范围 |

Polars 每批读取 1 万条记录。DuckDB 分别汇总订单产品和报价行再关联，避免多表连接造成重复计价。核对容差为 1 分，不自动换汇、调整税额或推算确收。BOM 保留配置原文，不按整机金额推算组件单价。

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
