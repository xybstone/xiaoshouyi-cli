import { canonical, template } from "./contracts.js";
import { FIELDJOB_ATTACHMENT_FIELD, fieldJobAttachmentLinkMatches } from "./fieldjob-attachments.js";
import { idSchema, object, type ActionContract, type RecordData, type ResourceQuery, type VerificationResult } from "./types.js";

type Checks = NonNullable<ActionContract["verify"]>["checks"];
type ReadPage = (spec: ResourceQuery, id: string, page: number, size: number, exactId?: string) =>
  Promise<{ records: RecordData[]; totalSize: number }>;
const REFERENCE_FIELDS = new Set(["entityType", "fieldJobPoolGroup", "dimDepart", "fieldJobAccountId",
  "fieldJobAssetId", "responsibleTE__c", "ownerId"]);
const OPTION_FIELDS = new Set(["priority", "status", "isBug__c", "products__c"]);

function normalizedId(value: unknown): string | undefined {
  if (typeof value !== "string" && !Number.isSafeInteger(value)) return undefined;
  return idSchema.safeParse(String(value)).success ? String(value) : undefined;
}

function createFieldMatches(field: string, actual: unknown, expected: unknown): boolean {
  if (REFERENCE_FIELDS.has(field)) {
    const id = normalizedId(object(actual).id ?? actual);
    return !!id && id === normalizedId(expected);
  }
  if (OPTION_FIELDS.has(field) && typeof expected === "number") {
    const option = object(actual).value ?? actual;
    return option === expected || option === String(expected);
  }
  return canonical(actual) === canonical(expected);
}

export function isStandardCreate(contract: ActionContract): boolean {
  return contract.verification === "verified" && contract.action === "create" && contract.authorization === "server" &&
    contract.request?.host === "api" && contract.request.method === "POST" &&
    contract.request.path === "/rest/data/v2.0/xobjects/fieldJob" && contract.request.encoding === "json";
}

/** Extend the built-in contract at read time, preserving hashes for already-issued plans. */
export function primaryChecks(contract: ActionContract, bindings: RecordData): Checks {
  const checks = contract.verify!.checks.map(({ field, expected }) => ({ field, expected: template(expected, bindings) }));
  if (isStandardCreate(contract) && !contract.verify!.query) {
    for (const [field, expected] of Object.entries(object(bindings.input))) {
      if (!checks.some((check) => check.field === field && canonical(check.expected) === canonical(expected)))
        checks.push({ field, expected });
    }
  }
  return checks;
}

export function verifyTicketRecord(record: RecordData, checks: Checks, create: boolean, attachmentLink: boolean): VerificationResult {
  const checkedFields: string[] = [], unverifiedFields: string[] = [], mismatches: string[] = [];
  const results = checks.map(({ field, expected }) => {
    const actual = record[field];
    if (actual === undefined || (actual === null && create && expected !== null)) {
      unverifiedFields.push(field);
      return { field, matched: false };
    }
    checkedFields.push(field);
    const matched = attachmentLink && field === FIELDJOB_ATTACHMENT_FIELD
      ? typeof expected === "string" && fieldJobAttachmentLinkMatches(actual, expected)
      : create ? createFieldMatches(field, actual, expected) : canonical(actual) === canonical(expected);
    if (!matched) mismatches.push(field);
    return { field, matched };
  });
  return { status: results.every((check) => check.matched) ? "verified" : "pending", checks: results,
    ...(create ? { checkedFields, unverifiedFields, mismatches } : {}) };
}

/** Require all conditions on the same row. Prefer a receipt ID, otherwise scan bounded pages. */
export async function verifyRelatedRecords(
  query: ResourceQuery, linkId: string, checks: Checks, readPage: ReadPage, name?: string,
): Promise<VerificationResult> {
  const result: VerificationResult = { status: "pending", checks: checks.map(({ field }) => ({
    field: name ? `${name}.${field}` : field, matched: false,
  })) };
  const incomplete = (): VerificationResult => ({ ...result, incompleteSources: [name ?? query.apiKey] });
  const idCheck = checks.find((check) => check.field === "id");
  const exactId = normalizedId(idCheck?.expected);
  if (!normalizedId(linkId) || (idCheck && !exactId)) return incomplete();
  const projection = { ...query, fields: [...new Set([...query.fields, query.linkField])] };
  const size = exactId || query.linkField === "id" ? 1 : 100;
  let total: number | undefined, previousId: string | undefined;
  for (let page = 1; page <= 10; page++) {
    const { records, totalSize } = await readPage(projection, linkId, page, size, exactId);
    total ??= totalSize;
    const remaining = total - (page - 1) * size;
    if (total !== totalSize || (size === 1 && total > 1) || records.length !== Math.min(size, remaining)) return incomplete();
    let complete = false;
    for (const row of records) {
      const id = normalizedId(row.id);
      if (!id || (exactId && exactId !== id) || (previousId && BigInt(id) >= BigInt(previousId))) return incomplete();
      previousId = id;
      const parent = row[query.linkField];
      if (normalizedId(object(parent).id ?? parent) !== linkId) return incomplete();
      let matches = true;
      checks.forEach(({ field, expected }, index) => {
        const matched = field === "id" ? id === normalizedId(expected) : row[field] !== undefined && canonical(row[field]) === canonical(expected);
        if (matched) result.checks[index].matched = true;
        else matches = false;
      });
      complete ||= matches;
    }
    if (complete) return { ...result, status: "verified" };
    if (remaining <= size) return result;
  }
  return incomplete();
}
