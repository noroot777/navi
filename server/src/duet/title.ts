// 讨论的起名：拿议题跟第一位讨论者要一个短标题，跟第一轮并行，不挡讨论。
import { parseAttachmentText } from "@navi/shared/attachments";
import { runEnvForOwner } from "../auth/run-env.js";
import { applyAutoTitle } from "../auto-title-apply.js";
import type { AgentExecutor } from "../executors/types.js";
import { waitServiceThaw } from "../runtime-handover-state.js";
import { registerShutdownCleanup } from "../shutdown-resources.js";
import * as P from "./prompts.js";

// Auto-generate a short list-friendly title from the topic — the duet analog of
// a single task's auto-title. Runs concurrently with round 1 (it doesn't block the
// duet) and is best-effort: on any failure the provisional title simply stays.
export async function genDuetTitle(
  taskId: string,
  topic: string,
  ex: AgentExecutor,
  cwd: string,
  runOwner: string | null,
): Promise<void> {
  try {
    // 起名只看议题正文:topic 末尾可能挂着一段附件路径块(用户在新建面板贴的图),
    // 那串绝对路径对起名毫无信息量,还会把 20 字的标题挤没。开场 prompt 仍拿完整
    // 的 topic —— 讨论者要靠那些路径去 Read。
    const said = parseAttachmentText(topic).body || topic;
    // 起名也是一次真的 CLI 调用 —— 同样要落在本人的配置目录里(§八),别让它成为
    // 唯一一条还摸得到宿主机 ~/.claude 的缝。
    const env = await runEnvForOwner(runOwner, ex.type);
    await waitServiceThaw(); // 服务准备重启时先不拉起(restart-freeze.ts)
    const handle = ex.run({ prompt: P.title(said), cwd, env });
    const stop = () => { try { handle.kill(); } catch { /* 已经退了 */ } };
    let text = "";
    // 收完流(或被停掉)之后照聊天那条收尾:kill + cleanup,CLI 甩到后台的后代也收掉,收不净的交给执行器的清理责任。
    const consumed = (async () => {
      try {
        for await (const event of handle.events) {
          if (event.kind === "text") text += event.text;
        }
      } finally {
        stop();
        await handle.cleanup?.().catch(() => {});
      }
    })();
    // 起名是尽力而为,重启时不值得摆进确认(名单里不列),但进程得跟着服务一起走:关服排空时停掉并等它收完尾
    // (shutdown-resources.ts),exit 那一下兜底。收完尾才撤这份责任。
    const release = registerShutdownCleanup(() => [], stop, async () => { stop(); await consumed.catch(() => {}); });
    try {
      await consumed;
    } finally {
      release();
    }
    const line = text.split("\n").map((l) => l.trim()).find(Boolean) ?? "";
    const newTitle = line.replace(/^标题[:：]\s*/, "").replace(/[`*"「」]/g, "").trim().slice(0, 20);
    // 不盖掉期间被改过的名:判据在写入口里(条件更新),不是先查一眼。
    await applyAutoTitle(taskId, newTitle || null);
  } catch {
    /* best effort */
  }
}
