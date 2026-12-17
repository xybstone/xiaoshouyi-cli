import type { Command } from "commander";
import { createObject, deleteObject, describeObject, getObject, queryObjects, updateObject } from "../services/object.service.js";
import { buildListQuery, buildSearchQuery } from "../utils/index.js";
import { businessAction, pageOptions, paged, parseData } from "./shared.js";

export function registerObjectCommands(parent: Command, key?: string, readCreateOnly = false) {
  function objectCommand(name: string, description: string) {
    const command = parent.command(name).description(description);
    return key ? command : command.argument("<apiKey>", "对象 apiKey");
  }
  objectCommand("get", "获取单条记录").argument("<id>", "记录 ID")
    .action(businessAction((_, first, second) => getObject(key ?? first, key ? first : second)));
  objectCommand("create", "创建记录").requiredOption("--data <json>", "记录数据 JSON")
    .action(businessAction((opts, apiKey) => createObject(key ?? apiKey, parseData(opts)), "write"));
  if (readCreateOnly) return;
  objectCommand("update", "更新记录").argument("<id>", "记录 ID").requiredOption("--data <json>", "待更新字段 JSON")
    .action(businessAction((opts, first, second) => updateObject(key ?? first, key ? first : second, parseData(opts)), "write"));
  objectCommand("delete", "删除记录（不可逆，需 --yes）").argument("<id>", "记录 ID")
    .action(businessAction((opts, first, second) => {
      if (!opts.yes && !opts.dryRun) throw new Error("删除操作不可逆，请加 --yes 确认");
      return deleteObject(key ?? first, key ? first : second);
    }, "write"));
}

export function registerListCommands(parent: Command, key: string, fields: string[], name: string) {
  paged(parent.command("list").description("分页查询"))
    .option("--sort <field>", `排序字段 id、${name} 或 createdAt`, "id")
    .option("--order <asc|desc>", "排序方向", "desc")
    .action(businessAction(opts => {
      const { offset, size } = pageOptions(opts);
      if (!["id", name, "createdAt"].includes(opts.sort ?? "")) throw new Error("无效的 --sort 排序字段");
      if (opts.order !== "asc" && opts.order !== "desc") throw new Error("--order 必须为 asc 或 desc");
      return queryObjects(buildListQuery(key, fields, { offset, size, order: `${opts.sort} ${opts.order}` }));
    }, "query"));
  paged(parent.command("search").description("名称前缀搜索").argument("<keyword>", "搜索关键词"))
    .action(businessAction((opts, keyword) => {
      const { offset, size } = pageOptions(opts);
      return queryObjects(`${buildSearchQuery(key, fields, keyword, [name])} order by id desc limit ${offset},${size}`);
    }, "query"));
}

export function registerCrudCommands(parent: Command): void {
  parent.command("query").description("SQL 查询").argument("<sql>", "SQL 查询语句")
    .action(businessAction((_, sql) => queryObjects(sql), "query"));
  parent.command("describe").description("获取对象字段元数据").argument("<apiKey>", "对象 apiKey")
    .action(businessAction((_, key) => describeObject(key), "describe"));
  registerObjectCommands(parent);
}
