// xiaoshouyi-cli 主入口 — Commander CLI 组装

import { Command } from "commander";
import pkg from "../package.json" with { type: "json" };
import { registerAuthCommands } from "./commands/auth.js";
import { registerCrudCommands } from "./commands/crud.js";
import { registerAccountCommands } from "./commands/account.js";
import { registerOpportunityCommands } from "./commands/opportunity.js";
import { registerVisitCommands } from "./commands/visit.js";
import { registerMetaCommands } from "./commands/meta.js";
import { registerApprovalCommands } from "./commands/approval.js";
import { registerTicketCommands } from "./commands/ticket.js";
import { registerCrmCommands } from "./commands/crm.js";
import { registerDataCommands } from "./commands/data.js";
import { installCliPolicy } from "./middleware/cli-policy.js";
import { handleError } from "./commands/shared.js";

const program = new Command();

program
  .name("xsy")
  .description("销售易 CRM 命令行工具")
  .version(pkg.version);

// ---- Phase 2: 认证 ----
installCliPolicy(program);
program.command("session").description("NeoCRM 本机只读工单会话").argument("<action>", "start | status | stop")
  .action(() => program.error("用法: xsy session start|status|stop"));
registerAuthCommands(program);

// ---- Phase 4: 通用 CRUD ----
registerCrudCommands(program);

// ---- Phase 5: 语义别名 ----
registerAccountCommands(program);
registerOpportunityCommands(program);
registerVisitCommands(program);

// ---- Phase 6: CLI 组装 ----
registerMetaCommands(program);
registerApprovalCommands(program);
registerTicketCommands(program);
registerCrmCommands(program);
registerDataCommands(program);

program.parseAsync().catch(handleError);
