# CRM 字段资料（本地生成，不入仓库）

销售易的字段定义、枚举值和对象关联属于各租户自己的组织配置，不同公司的 CRM 各不相同，
因此这些文件**不随仓库分发**，由使用方用本人账号在本机生成。

## 生成

```bash
# 需要先登录：xsy auth login
xsy crm sync
```

默认输出到 `~/.xiaoshouyi/crm-metadata/`。换目录用 `--dir`，或设置环境变量：

```bash
export XSY_CRM_KNOWLEDGE_DIR=/path/to/crm-metadata
```

只看状态、不生成：

```bash
xsy crm status
```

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
