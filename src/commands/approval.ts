import type { Command } from "commander";
import { withAuth } from "../middleware/auth-check.js";
import { businessAction, pageOptions, paged } from "./shared.js";
import { loginCrm } from "../api/crm-client.js";
import { queryApprovalWorkItems, getApprovalWorkItem, executeApprovalAction } from "../services/approval.service.js";

export function registerApprovalCommands(parent: Command): void {
  const approval = parent.command("approval").description("审批操作");
  paged(approval.command("list").description("审批待办列表"))
    .option("--status <n>", "仅支持 0 待审批，历史视图尚未核验", "0")
    .action(businessAction(opts => {
      const { page, size } = pageOptions(opts);
      return queryApprovalWorkItems(opts.status === "0" ? 0 : NaN, page, size);
    }));
  approval.command("get").description("审批待办详情").argument("<id>", "审批待办 ID")
    .action(businessAction((_, id) => getApprovalWorkItem(id)));
  for (const action of ["approve", "reject"] as const) {
    approval.command(action).description(action === "approve" ? "批准审批" : "驳回审批")
      .argument("<id>", "审批待办 ID").option("--comment <text>", "审批意见")
      .action(businessAction((opts, id) => executeApprovalAction(id, action, opts.comment), "write"));
  }
  approval.command("refresh-cookie").description("自动刷新 CRM Cookie（基于已存储的凭据）")
    .action(withAuth(async () => {
      await loginCrm();
      console.log(JSON.stringify({ status: "ok", message: "CRM Cookie 已自动刷新" }, null, 2));
    }));
}
