// 通知 → 苹果要的那段 JSON（docs/hub.md 17.5）。任务 id、项目 id、种类、哪台电脑放在 `aps` 外面，手机点开时据此打开对应的任务。
import { hubMachineId } from "@navi/shared/hub";
import type { HubNotice } from "@navi/shared/hub-push";
import type { BindingRow } from "../bindings.js";
import { machineName, twinTag } from "../machine-pick.js";

/** 苹果对普通通知的上限。 */
export const PAYLOAD_MAX = 4_096;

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

export function noticePayload(notice: HubNotice, binding: BindingRow, machines: BindingRow[]): string {
  const subtitle = [clipToBytes(notice.subtitle, 240), clipToBytes(whichMachine(binding, machines), 240)].filter(Boolean).join(" · ");
  const build = (title: string, body: string) => JSON.stringify({
    aps: {
      alert: { title, ...(subtitle ? { subtitle } : {}), body },
      sound: "default",
      "thread-id": notice.taskId,
    },
    taskId: notice.taskId, projectId: notice.projectId, kind: notice.kind, machine: hubMachineId(binding.fingerprint),
  });
  const room = PAYLOAD_MAX - Buffer.byteLength(build("", ""));
  const title = clipToBytes(notice.title, Math.floor(room / 3));
  return build(title, clipToBytes(notice.body, room - jsonBytes(title)));
}

export const testPayload = (): string => JSON.stringify({
  aps: { alert: { title: "Navi", body: "测试通知：这部手机收得到" }, sound: "default", "thread-id": "navi-test" },
  kind: "test",
});
