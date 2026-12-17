import type { Command } from "commander";
import { registerListCommands, registerObjectCommands } from "./crud.js";
import { registerFollows } from "./visit.js";

export function registerAccountCommands(parent: Command): void {
  const account = parent.command("account").description("客户操作");
  registerListCommands(account, "account", ["id", "accountName", "phone", "createdAt"], "accountName");
  registerObjectCommands(account, "account");
  registerFollows(account, "account");
}
