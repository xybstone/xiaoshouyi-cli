# CRM 字段资料（本地生成，不入仓库）

销售易的字段定义、枚举值和对象关联属于各租户自己的组织配置，不同公司的 CRM 各不相同，
因此这些文件**不随仓库分发**，由使用方用本人账号在本机生成。

## 生成

```bash
# 需要先登录：xsy auth login
xsy crm sync
```

技服工单另运行 `xsy crm sync --tickets`，同步 `fieldJob`、`account`、`user`、`fieldJobSea`、`fieldJobSeaItem` 和 `department`，保留已有销售对象。CLI 应使用与 MCP 进程相同的认证来源和 `XSY_CRM_KNOWLEDGE_DIR`。需要刷新时加 `--force`。

同步只提供字段定义。业务类型须另核对当前可用类型，客户、业务类型、池和部门的解析还需配置已核验的工单引用契约。可把当前账号确认过的组合保存在关键字典 `fieldJob.technicalSupport.references` 中，调用 `sales_crm_field_dictionary` 并传 `{"dictionaryOnly":true}` 读取。选择前核对适用范围，通过 `tickets_prepare` 的 `references` 显式传入，避免同名误选。字段资料或历史样本无法单独证明新建表单默认值。

默认输出到 `~/.xiaoshouyi/crm-metadata/scopes/<账号摘要>/`。可用 `--dir` 或以下环境变量切换根目录。

```bash
export XSY_CRM_KNOWLEDGE_DIR=/path/to/crm-metadata
```

只看状态、不生成：

```bash
xsy crm status
```

核实旧版资料的租户和账号后，用 `xsy crm sync --migrate-legacy` 将未分账号的旧资料绑定到当前身份，或重新执行同步。普通同步和读取不会回退到未绑定的缓存。环境静态令牌或缺少稳定身份信息时按令牌隔离，轮换后重新同步。

`current.json` 指向 `versions/<版本号>/` 下的两份生成文件。手工整理的字典和指南保存在当前账号目录。`xsy crm sync --force --only fieldJob` 只刷新所选对象。部分请求失败时保留此前的整版缓存。

## 生成的文件

| 文件 | 内容 | 由谁生成 |
| --- | --- | --- |
| `crm-field-metadata-full.json` | `order`、`orderProduct`、`quote`、`quoteLine`、`product`、`priceBook`、`priceBookEntry`、`account`、`opportunity` 的完整字段元数据 | `xsy crm sync` |
| `crm-enums-and-relations.json` | 上述对象的枚举字段与可选值 | `xsy crm sync` |
| `crm-key-field-dictionary.json` | 关键词筛选后的关键字段字典 | 人工整理 |
| `CRM字段字典与分析映射.md` | 字段语义、对象关系、金额规则、BOM 口径和分析映射 | 人工整理 |

后两项属于业务口径整理，需要按自己公司的实际用法编写，`xsy crm sync` 不生成。
缺失时，相关 MCP 工具按已有部分返回，不会失败。

## 更新规则

字段类型、标签、关联对象和枚举以完整 metadata 为准；字段用途和业务口径以字段字典和项目规则为准。
CRM 字段随租户配置变化，分析前重新执行 `xsy crm sync --force` 刷新即可。
