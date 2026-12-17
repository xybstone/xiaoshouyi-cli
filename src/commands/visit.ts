import type { Command } from "commander";
import { businessAction, pageOptions, paged } from "./shared.js";
import { fetchActivityRecords, CRM_OBJECT_ACCOUNT, CRM_OBJECT_OPPORTUNITY } from "../api/crm-client.js";
import { registerObjectCommands } from "./crud.js";

export function registerFollows(parent: Command, object?: "account" | "opportunity"): void {
  const command = paged(parent.command(object ? "follows" : "list").description("跟进记录").argument("<itemId>", "客户或商机 ID"));
  if (!object) command.option("--object <type>", "关联对象 account 或 opportunity", "account");
  command.action(businessAction((opts, id) => {
    const type = object ?? opts.object;
    if (type !== "account" && type !== "opportunity") throw new Error("--object 必须为 account 或 opportunity");
    const { page, size } = pageOptions(opts);
    return fetchActivityRecords(type === "account" ? CRM_OBJECT_ACCOUNT : CRM_OBJECT_OPPORTUNITY, id, page, size);
  }, "cookie"));
}

export function registerVisitCommands(parent: Command): void {
  const visit = parent.command("visit").description("跟进操作");
  registerFollows(visit);
  registerObjectCommands(visit, "visitRecord", true);
}
