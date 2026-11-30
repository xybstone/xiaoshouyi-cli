// xiaoshouyi-cli 主入口 — Commander CLI 组装

// 自动加载当前目录的 .env 文件（不覆盖已有环境变量）
try { process.loadEnvFile(); } catch { /* .env 不存在则跳过 */ }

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

const program = new Command();

program
  .name("xsy")
  .description("销售易 CRM 命令行工具")
  .version(pkg.version)
  .option("--format <format>", "输出格式: json | table | raw", "json")
  .option("--jq <expr>", "jq 表达式过滤 JSON 输出")
  .option("--fields <fields>", "只输出指定字段，逗号分隔")
  .option("-v, --verbose", "详细输出")
  .option("--debug", "调试输出")
  .option("-y, --yes", "跳过确认（危险操作必须）")
  .option("--dry-run", "预览不执行")
  .option("--timeout <seconds>", "HTTP 超时（秒）", "30");

// ---- Phase 2: 认证 ----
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

program.parse();
