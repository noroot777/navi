// Hub 相关的两组接口（shared/src/hub.ts 是形状）：
//  · Hub 自己的（浏览器 ↔ Hub）：绑定码、绑定列表、改名、解绑、更新 Hub 程序、手机通知的密钥。只在经 Hub 打开的页面上用。
//  · 本机的「设置 → Hub」：连接状态、绑定、解绑、开关、飞书深链那一问、留账、上传 / 导出前端包。只认本机自己
//    的页面，经 Hub 一律不收（Hub 也不转 `/api/hub/*`）。
import type {
  HubAuditEntry, HubBindCode, HubBindCodeState, HubBindingView, HubBindPreviewView, HubConnectionView, HubLocalPermissions, HubMachineRename, HubMachineView,
  HubProgramView, HubUnbindOutcome, HubWebImportResult,
} from "@navi/shared/hub";
import type { PushKeyRequest, PushKeyView, PushStatus, PushTestResult } from "@navi/shared/hub-push";
import type { PushRelayPatch, PushRelayView, RelayUsage } from "@navi/shared/push-relay";
import { apiError, apiPath, id, json, parseBody, request } from "../lib/apiClient.ts";

export const hubAccountApi = {
  mintBindCode: () => request<HubBindCode>("/hub/bind-code", json("POST")),
  /** 那个码绑成了没有、绑的是哪台。 */
  bindCodeState: (codeId: string) => request<HubBindCodeState>(`/hub/bind-code/${id(codeId)}`),
  /** 自己名下的电脑，带此刻在不在线。 */
  machines: () => request<HubMachineView[]>("/hub/machines"),
  /** 绑定记录：管理员看到的是全部账号的。 */
  bindings: () => request<HubBindingView[]>("/hub/bindings"),
  /** 给自己名下的一台起名；空串 = 用回电脑自己的名字。 */
  rename: (fingerprint: string, name: string) => request<HubMachineView>(`/hub/bindings/${id(fingerprint)}`, json("PATCH", { name } satisfies HubMachineRename)),
  unbind: (fingerprint: string) => request<{ ok: true }>(`/hub/bindings/${id(fingerprint)}`, json("DELETE")),
  /** Hub 程序自己的版本和更新，只有管理员。 */
  program: () => request<HubProgramView>("/hub/program"),
  /** 同上，不去问最新是哪一版：盯着更新进度时用。 */
  programProgress: () => request<HubProgramView>("/hub/program?check=0"),
  /** 苹果的推送密钥，只有管理员。私钥只上传、不回来。 */
  pushKey: () => request<PushKeyView>("/hub/push/key"),
  savePushKey: (key: PushKeyRequest) => request<PushKeyView>("/hub/push/key", json("PUT", key)),
  clearPushKey: () => request<PushKeyView>("/hub/push/key", json("DELETE")),
  /** 经哪个中转发、替不替别的 Hub 转发（docs/hub.md 17.6），只有管理员。 */
  pushRelay: () => request<PushRelayView>("/hub/push/relay"),
  setPushRelay: (patch: PushRelayPatch) => request<PushRelayView>("/hub/push/relay", json("PATCH", patch)),
  servePushRelay: (on: boolean) => request<PushRelayView>("/hub/push/relay/serving", json("PUT", { on })),
  pushRelayUsage: () => request<RelayUsage>("/hub/push/relay/usage"),
  banPushHub: (fingerprint: string, banned: boolean) => request<RelayUsage>(`/hub/push/relay/hubs/${id(fingerprint)}`, json("PUT", { banned })),
  /** 自己名下开了通知的手机。 */
  push: () => request<PushStatus>("/hub/push"),
  testPush: (deviceId: string) => request<PushTestResult>(`/hub/push/devices/${id(deviceId)}/test`, json("POST")),
  updateProgram: (version: string) => request<HubProgramView>("/hub/program/update", json("POST", { version })),
};

export const hubLocalApi = {
  connection: () => request<HubConnectionView>("/hub/connection"),
  preview: (hubUrl: string, code: string) => request<HubBindPreviewView>("/hub/connection/preview", json("POST", { hubUrl, code })),
  bind: (hubUrl: string, code: string) => request<HubConnectionView>("/hub/connection", json("POST", { hubUrl, code, acknowledged: true })),
  patch: (patch: { enabled?: boolean; permissions?: Partial<HubLocalPermissions> }) => request<HubConnectionView>("/hub/connection", json("PATCH", patch)),
  unbind: () => request<HubUnbindOutcome>("/hub/connection", json("DELETE")),
  answerFeishuLink: (use: "hub" | "keep") => request<HubConnectionView>("/hub/connection/feishu-link", json("POST", { use })),
  audit: (limit = 50) => request<HubAuditEntry[]>(`/hub/audit?limit=${limit}`),
  /** 管理员的个人密钥只经过这一次请求，本机不存（docs/hub.md 5.5）。 */
  uploadWeb: (adminKey: string) => request<HubWebImportResult>("/hub/upload-web", json("POST", { adminKey })),
  /** 导出前端包：拿到文件和管理员要跑的那条命令（响应头 `x-navi-import-command`）。 */
  async exportWeb(): Promise<{ blob: Blob; name: string; command: string | null }> {
    const response = await fetch(apiPath("/hub/export-web"));
    if (!response.ok) throw apiError(response, await parseBody(response));
    const name = /filename="([^"]+)"/.exec(response.headers.get("content-disposition") ?? "")?.[1] ?? "navi-web.tar.gz";
    return { blob: await response.blob(), name, command: response.headers.get("x-navi-import-command") };
  },
};
