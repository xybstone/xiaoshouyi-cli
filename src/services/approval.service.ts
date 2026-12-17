// 审批服务 — 通过 CRM 域 creekflow 接口查询和处理审批

import axios from "axios";
import { getAuthManager } from "../auth/manager.js";
import { getCrmCookie } from "../api/crm-client.js";
import { CRM_BASE_URL } from "../config.js";
import { cliTimeout, previewWrite } from "../middleware/cli-policy.js";
import { crmId, crmPage, type CrmPage, type CrmPageMetadata } from "../api/crm-page.js";
import type { ApiResponse } from "../types/index.js";

// ---- 常量 ----

const CRM_REST_BASE = `${CRM_BASE_URL}/rest/data/v2.0/creekflow/approval`;

// ---- Types ----

interface CreekflowTaskRecord {
  id: string;
  name?: string;
  procName?: string;
  approvalStartUser?: { uid: number; name: string; departName: string };
  approvalCurUser?: { uid: number; name: string };
  approvalInstStatus?: number;
  status?: number;
  approvalObjectApiKey?: string;
  objectApikey?: string;
  approvalObjectId?: number;
  dataId?: string;
  approvalId?: string;
  insProcId?: string;
  taskDefKey?: string;
  [key: string]: unknown;
}

interface CreekflowQueryResponse {
  code: number | string;
  msg: string;
  data?: CrmPageMetadata & {
    records?: CreekflowTaskRecord[];
  };
}

// ---- 工具函数 ----

function getCrmHeaders(cookie: string) {
  const mgr = getAuthManager();
  const status = mgr.getStatus();
  const cookieId = cookie.match(/(?:^|;\s*)c-user=(\d+)(?:;|$)/)?.[1];
  if (cookieId && process.env.XSY_USER_ID && cookieId !== process.env.XSY_USER_ID)
    throw new Error("CRM Cookie 所属账号与 XSY_USER_ID 不一致");
  const userId = cookieId || process.env.XSY_USER_ID;
  return {
    "Content-Type": "application/json",
    Accept: "application/json, text/plain, */*",
    "xsy-client-type": "web",
    "xsy-device": "3",
    ...(status.tenantId && { "xsy-tenant-id": status.tenantId }),
    ...(userId && { "xsy-user-id": userId }),
  };
}

async function getCookieOrThrow(): Promise<string> {
  const cookie = getCrmCookie();
  if (!cookie) {
    throw new Error("请先配置 CRM Cookie: xsy auth crm-cookie --auto");
  }
  return cookie;
}

// ---- 查询待审批 ----

/**
 * 查询审批待办列表
 * POST /rest/data/v2.0/creekflow/approval/flowTask/query
 */
export async function queryApprovalWorkItems(
  statusFilter = 0,
  page = 1,
  size = 20,
): Promise<ApiResponse<CrmPage | null>> {
  if (statusFilter !== 0) return { code: 400, msg: "仅支持 --status 0 待审批，已通过和已驳回视图尚未核验", result: null };
  try {
    const cookie = await getCookieOrThrow();

    const requestBody = {
      data: {
        viewEntityApiKey: "creekflowTask",
        dataViewApiKey: "approvalTask_view_pending",
        dataType: "new",
        pagesize: size,
        pagenum: page - 1,
        conditions: [],
        objectConditions: {
          conditions: [],
          toSearchColumns: [],
          sortorder: "",
          sortdatafield: "",
        },
        toSearchColumns: [],
      },
    };

    const response = await axios.post<CreekflowQueryResponse>(
      `${CRM_REST_BASE}/flowTask/query`,
      requestBody,
      {
        timeout: cliTimeout(),
        maxRedirects: 0,
        validateStatus: () => true,
        headers: {
          Cookie: cookie,
          ...getCrmHeaders(cookie),
        },
      }
    );

    const data = response.data;

    if (response.status < 200 || response.status >= 300) return { code: response.status, msg: "查询审批待办失败，请核对 CRM 会话及权限", result: null };
    if (data?.code !== 200 && data?.code !== "200") {
      return {
        code: Number(data?.code) === 200 ? 502 : Number(data?.code) || 500,
        msg: data?.msg || "查询审批待办失败",
        result: null,
      };
    }

    const records = data.data?.records;
    if (!Array.isArray(records) || records.length > size) throw new Error("CRM 返回的审批分页记录无效");
    const mapped = records.map((r) => ({
      id: crmId(r?.id),
      name: r.name || r.procName || "",
      processName: r.procName || "",
      applicantName: r.approvalStartUser?.name || "",
      applicantDept: r.approvalStartUser?.departName || "",
      approverName: r.approvalCurUser?.name || "",
      status: r.approvalInstStatus ?? r.status ?? "",
      objectApiKey: r.objectApikey || r.approvalObjectApiKey || "",
      objectId: r.approvalObjectId == null ? "" : crmId(r.approvalObjectId),
      dataId: r.dataId ? crmId(r.dataId) : "",
      insProcId: r.insProcId ? crmId(r.insProcId) : "",
      taskDefKey: r.taskDefKey || "",
    }));

    return {
      code: 200,
      msg: "操作成功",
      result: crmPage(data.data!, mapped, page, size),
    };
  } catch (err) {
    // 处理 cookie 过期
    if (axios.isAxiosError(err) && err.response?.status === 401) {
      throw new Error("CRM Cookie 已过期，请重新设置: xsy auth crm-cookie --auto");
    }
    throw err;
  }
}

// ---- 审批详情 ----

export async function getApprovalWorkItem(
  id: string,
): Promise<ApiResponse> {
  const seen = new Set<string>();
  const size = 100;
  for (let page = 1; page <= 100; page++) {
    const response = await queryApprovalWorkItems(0, page, size);
    if (response.code !== 200 || !response.result) return response;
    const { records, hasMore } = response.result;
    for (const record of records) {
      const key = String(record.id);
      if (seen.has(key)) return { code: 409, msg: "审批分页存在重复记录，请刷新待办后重试查询", result: null };
      seen.add(key);
    }
    const record = records.find(item => item.id === id);
    if (record) return { code: 200, msg: "操作成功", result: record };
    if (hasMore === false || (hasMore == null && records.length < size))
      return { code: 404, msg: "未找到该审批待办，可能已被处理", result: null };
  }
  return { code: 409, msg: "审批待办超过 100 页查询上限，无法确定记录是否存在", result: null };
}

// ---- 批准/驳回 ----

/**
 * 执行审批操作
 * POST /rest/data/v2.0/creekflow/approval/userTaskLog/{objectApiKey}
 */
export async function executeApprovalAction(
  id: string,
  action: "approve" | "reject",
  comment?: string,
): Promise<ApiResponse> {
  const preview = previewWrite({ method: "POST", action, id, comment: comment ?? "", requiresPendingLookup: true });
  if (preview) return preview;
  try {
    const cookie = await getCookieOrThrow();
    const lookup = await getApprovalWorkItem(id);
    if (lookup.code !== 200 || !lookup.result) return lookup;
    if (cookie !== getCrmCookie()) throw new Error("CRM 会话已更换，请重新核验审批待办");
    const record = lookup.result as Record<string, unknown>;

    const objectApiKey = record.objectApiKey as string;
    const dataId = record.dataId as string;
    const insProcId = record.insProcId as string;
    const taskDefKey = record.taskDefKey as string;

    if (!objectApiKey || !/^[A-Za-z][A-Za-z0-9_]*$/.test(objectApiKey) || !dataId) {
      return {
        code: 400,
        msg: "审批记录缺少必要字段（objectApiKey, dataId）",
        result: null,
      };
    }

    const requestBody = {
      data: {
        action: action === "approve" ? "agree" : "reject",
        procdefId: insProcId,
        nextTaskDefKey: null,
        usertaskLogId: id,
        nextUserTasks: [],
        ccs: [],
        comment: comment || "",
        operateApiKey: "",
        xObjectApiKey: objectApiKey,
        dataId,
        srcTaskDefKey: taskDefKey || null,
        srcProcInstId: null,
      },
    };

    const response = await axios.post(
      `${CRM_REST_BASE}/userTaskLog/${objectApiKey}`,
      requestBody,
      {
        timeout: cliTimeout(),
        maxRedirects: 0,
        validateStatus: () => true,
        headers: {
          Cookie: cookie,
          ...getCrmHeaders(cookie),
        },
      }
    );

    if (response.status < 200 || response.status >= 300) return { code: response.status, msg: "CRM 审批请求异常，请先回查待办，不要重复提交", result: null };
    const result = (response.data ?? {}) as Record<string, unknown>;
    const resultCode = result.code ?? result.status;

    if (resultCode === 200 || resultCode === "200" || resultCode === 0 || resultCode === "0") {
      return {
        code: 200,
        msg: action === "approve" ? "已批准" : "已驳回",
        result: result.data || result,
      };
    }

    return {
      code: Number(resultCode) === 200 ? 502 : Number(resultCode) || 500,
      msg: (result.msg as string) || (action === "approve" ? "审批失败" : "驳回失败"),
      result: result.data || null,
    };
  } catch (err) {
    if (axios.isAxiosError(err) && err.response?.status === 401) {
      throw new Error("CRM Cookie 已过期，请重新设置: xsy auth crm-cookie --auto");
    }
    throw err;
  }
}
