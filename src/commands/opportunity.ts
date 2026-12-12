import type { Command } from "commander";
import { registerListCommands, registerObjectCommands } from "./crud.js";
import { registerFollows } from "./visit.js";
import { queryObjects } from "../services/object.service.js";
import { businessAction } from "./shared.js";

export function registerOpportunityCommands(parent: Command): void {
  const opp = parent.command("opportunity").description("商机操作");
  registerListCommands(opp, "opportunity", ["id", "opportunityName", "money", "createdAt"], "opportunityName");
  registerObjectCommands(opp, "opportunity");
  registerFollows(opp, "opportunity");
  opp.command("stages").description("商机阶段定义")
    .action(businessAction(() => queryObjects("select id,name from oppProcess order by id"), "query"));
}
