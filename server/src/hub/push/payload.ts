// 通知 → 苹果要的那段 JSON（docs/hub.md 17.5）。标题、正文、是哪条任务、哪台电脑都封在 `sealed` 里，只有那部手机解得开；经过的人
// （中转、苹果）看到的只有 `aps` 里那句不含内容的话，手机解不开时显示的也是它。直接发、经中转发是同一种格式。
import { hubMachineId } from "@navi/shared/hub";
import type { HubNotice } from "@navi/shared/hub-push";
import type { BindingRow } from "../bindings.js";
import { machineName, twinTag } from "../machine-pick.js";
import { seal, SEAL_OVERHEAD, sealKeyOf } from "./seal.js";

/** 苹果对普通通知的上限。 */
const PAYLOAD_MAX = 4_096;

const segmenter = new Intl.Segmenter("zh", { granularity: "grapheme" });
const jsonBytes = (text: string): number => Buffer.byteLength(JSON.stringify(text)) - 2;

/** 截到 JSON 里不超过 `max` 字节，按字截，不切开一个字或表情。 */
export function clipToBytes(text: string, max: number): string {
  if (jsonBytes(text) <= max) return text;
  const room = max - jsonBytes("…");
  if (room <= 0) return "";
  let size = 0;
  let out = "";
  for (const { segment } of segmenter.segment(text)) {
    size += jsonBytes(segment);
    if (size > room) break;
    out += segment;
  }
  return out ? `${out.trimEnd()}…` : "";
}

/** 哪台电脑：名下不止一台时才写进副标题，有同名的再带上编号。 */
function whichMachine(binding: BindingRow, machines: BindingRow[]): string {
  if (machines.length < 2) return "";
  const tag = twinTag(binding, machines);
  return `${machineName(binding)}${tag ? `（${tag}）` : ""}`;
}

/** 交给苹果的那一整段。`sealed` 为 null：那部手机的应用是旧的，没给公钥，只告诉它有通知。 */
export const apnsPayload = (sealed: string | null): string => JSON.stringify({
  aps: {
    alert: { title: "Navi", body: sealed === null ? "有新通知。更新 iPhone 上的 Navi 才看得到内容" : "有新通知，打开 Navi 查看" },
    sound: "default",
    // 有它系统才先交给应用里解密的那一段（ios/Push/NotificationService.swift）。
    ...(sealed === null ? {} : { "mutable-content": 1 }),
  },
  ...(sealed === null ? {} : { sealed }),
});

/** 封好以后（base64）最长多少，和封之前最长多少字节。 */
export const SEALED_MAX = Math.floor((PAYLOAD_MAX - Buffer.byteLength(apnsPayload(""))) / 4) * 4;
const CONTENT_MAX = (SEALED_MAX / 4) * 3 - SEAL_OVERHEAD;

/** 要封起来的内容。`thread`：通知中心里归成一组的。 */
export function noticeContent(notice: HubNotice, binding: BindingRow, machines: BindingRow[]): string {
  const subtitle = [clipToBytes(notice.subtitle, 240), clipToBytes(whichMachine(binding, machines), 240)].filter(Boolean).join(" · ");
  const build = (title: string, body: string) => JSON.stringify({
    title, ...(subtitle ? { subtitle } : {}), body, thread: notice.taskId,
    taskId: notice.taskId, projectId: notice.projectId, kind: notice.kind, machine: hubMachineId(binding.fingerprint),
  });
  const room = CONTENT_MAX - Buffer.byteLength(build("", ""));
  const title = clipToBytes(notice.title, Math.floor(room / 3));
  return build(title, clipToBytes(notice.body, room - jsonBytes(title)));
}

export const testContent = (): string => JSON.stringify({ title: "Navi", body: "测试通知：这部手机收得到", thread: "navi-test", kind: "test" });

/** 封给这部手机。没有公钥的（旧应用）回 null。 */
export function sealFor(sealKey: string | null, content: string): string | null {
  const key = sealKey === null ? null : sealKeyOf(sealKey);
  return key && seal(Buffer.from(content), key).toString("base64");
}
