# 在一个 MCP 进程中验收工单

`scripts/ticket-live-acceptance.mjs` 可以让可信宿主在多次确认之间保留同一个本地 stdio MCP 进程。服务复用 OAuth 会话，每次执行仍重新检查目标、权限和计划。只需要单次调用时，原来的 CLI 入口继续可用。

## 宿主集成

在项目根目录运行 `npm run build`。配置已有的 CRM 认证来源、`XSY_TICKET_CONTRACTS` 和 `XSY_TICKET_STATE_DIR`。需要执行时，在启动会话前配置 `XSY_TICKET_WRITES=1` 和至少 32 字节的 `XSY_TICKET_APPROVAL_SECRET`。审批系统与 MCP 服务端持有签名密钥。签名格式见[工单接入指南](../skill/references/tickets/README.md)。

下例中的 `manifest` 是已审核的测试清单，第一项必须创建标题以 `[CLI-LIFECYCLE-TEST] ` 开头的新测试单。`output` 是当前清单的私有证据目录。`host.review` 由宿主实现，向审批人展示具体目标、输入、最终请求及影响。审批通过后它返回本次指纹、签名和授权来源，取消时返回空值。

```js
import { createMcpAcceptanceSession } from "./scripts/ticket-live-acceptance.mjs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

const session = createMcpAcceptanceSession();
try {
  const run = { manifest, output };
  let report = await session.run({ ...run, mode: "prepare" });
  while (!report.complete) {
    const step = report.steps.find(s => s.key === report.pendingStep);
    if (step?.outcome !== "awaiting_approval") break;
    const preview = JSON.parse(await readFile(join(output, step.planArtifact), "utf8"));
    const approved = await host.review(preview.result.plan);
    if (!approved) break;
    report = await session.run({
      ...run, mode: "execute", confirm: approved.fingerprint,
      confirmationReference: approved.reference, approval: approved.signature,
    });
  }
} finally {
  await session.close();
}
```

每次 `execute` 最多执行一笔已确认计划。成功后脚本可以准备下一笔，等待独立审批。签名中的 `planId`、`fingerprint`、`purpose` 和有效期由 MCP 校验。审批来源以签名内的 `approvedBy` 和 `reference` 为准。签名不写入证据目录。

省略 `mode` 默认为 `dry-run`，不会启动服务或调用 CRM。会话串行使用，结束时调用 `close()`。变更凭据来源或切换账号时重新建立会话。已有检查点继续使用原来的 CLI 或 MCP 通道。

## 单次命令

`--mcp-stdio` 在**一次脚本调用**内复用一个本地 MCP 进程。多次独立运行脚本会分别启动进程。跨多次确认的复用需要上面的宿主会话。

```sh
node scripts/ticket-live-acceptance.mjs --mcp-stdio \
  --manifest "$manifest_path" --output "$evidence_dir" --prepare
```

`--execute` 仍要求 `--confirm` 和 `--confirmation-reference`。额外将一笔已签署的宿主审批字符串通过标准输入传给脚本，随后关闭输入流。脚本拒绝从交互终端读取签名。脚本退出码 `2` 表示清单尚未完成，查看输出的 `pending` 判断下一步。

超时、断连、崩溃或回读未完成时，保留相同清单、账本和证据目录，先用 `mode: "reconcile"` 或下面的命令核对原操作。

```sh
node scripts/ticket-live-acceptance.mjs --mcp-stdio \
  --manifest "$manifest_path" --output "$evidence_dir" --reconcile
```

## 复测

```sh
npm test -- tests/integration/tickets/mcp-acceptance-session.test.ts tests/integration/tickets/live-acceptance.test.ts
```

合成清单包含创建、提交、派工三次独立确认，每步额外核对预期状态。测试通过同一个 MCP 连接执行 15 次工具调用，覆盖创建来源、目标保护、逐笔签名和各步回读。旧脚本为同样的流程启动 17 次 CLI，其中两次为已准备计划执行前的重复目标查询。测试还验证了签名错误和写后断连恢复。这里统计的是调用次数，实际耗时取决于 CRM 响应和审批等待时间。
