import { createHash } from "node:crypto";
import type { TaskHandoff } from "@navi/shared";
import { HandoffError, type HandoffFilePayload, type HandoffManifest, type HandoffPingResponse } from "./handoff-types.js";

// 上一跳收过讨论，这一跳即使只剩 [] 也在传达删除。协议能力与可忽略的智能体差异分开处理。
export function discussionVersion(ping: HandoffPingResponse, marker: TaskHandoff | null, count: number): 1 | 2 {
  // 升级前的接入、已移回和待确认标记都可能缺回执，不能由此推断另一端也没有旧档。
  const knownEmpty = !marker || marker.discussionSync === "empty"
    || (marker.discussionSync === undefined && !marker.pending && marker.discussionReceipt?.startsWith("0:"));
  if (!count && knownEmpty) return 1;
  if (ping.discussionSnapshots !== true) {
    throw new HandoffError("对端不支持完整保留讨论记录和最终意见，请先升级对端 Navi 再接力或移回。", 409);
  }
  return 2;
}

export function isDiscussionArtifact(file: HandoffFilePayload): boolean {
  if (file.kind !== "run-artifact") return false;
  const first = file.rel.split(/[\\/]/).find(part => part !== "." && part !== "");
  return first?.replace(/[. ]+$/, "").toLowerCase() === "discussions";
}

// 两端在上传路径改写前对同一份线上数据取摘要。回执只随成功的任务事务持久化。
export function discussionReceipt(m: HandoffManifest): string | undefined {
  const items = m.freeWorkflow?.discussions;
  if (m.version === 1 && !items?.length) return undefined;
  const hash = createHash("sha256").update(JSON.stringify([m.task.id, m.transferId, items]));
  const files = m.files.filter(isDiscussionArtifact).sort((a, b) => a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0);
  for (const file of files) hash.update(JSON.stringify(file.rel)).update(file.dataBase64);
  return `${items?.length ?? 0}:${hash.digest("hex")}`;
}

export function confirmDiscussionReceipt(
  taskId: string,
  reply: { taskId: string; idempotent?: boolean; discussionReceipt?: string },
  sent?: string,
  first?: string,
) {
  if (!sent) return;
  const expected = reply.idempotent ? first : sent;
  if (reply.taskId !== taskId || !expected || reply.discussionReceipt !== expected) {
    throw new HandoffError("对端未确认完整接收这次讨论快照，请核对对端 Navi 版本并升级后重试", 502, true);
  }
}
