// agy 的 PreToolUse 钩子进程（agy-confine.ts 写进 `.agents/hooks.json`）：stdin 收一次工具调用，stdout 回一句决定。
// 自己出错也要回「拒」并以 0 退出：agy 把非零退出、坏 JSON 当成没说话（docs/hooks「fail open」）。
import { readFileSync } from "node:fs";
import { agyToolRefusal, type AgyScope, type AgyToolCall } from "./agy-scope-gate.js";

function decide(): Record<string, string> {
  try {
    const scope = JSON.parse(Buffer.from(process.argv[2] ?? "", "base64").toString("utf8")) as AgyScope;
    const input = JSON.parse(readFileSync(0, "utf8")) as { toolCall?: AgyToolCall; cwd?: string };
    const reason = agyToolRefusal(scope, input.toolCall ?? {}, input.cwd ?? "");
    return reason ? { decision: "deny", reason } : {};
  } catch (error) {
    return { decision: "deny", reason: `Navi 没能核对这次调用：${error instanceof Error ? error.message : String(error)}` };
  }
}

process.stdout.write(JSON.stringify(decide()));
