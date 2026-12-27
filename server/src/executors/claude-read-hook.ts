// claude 的 PermissionRequest 钩子进程（claude-read-gate.ts 写进那一轮的 `--settings`）：stdin 收一次询问，该放行的在
// stdout 答一句，别的什么都不说。
import { readFileSync } from "node:fs";
import { readAllowed, type PermissionAsk, type ReadGateScope } from "./claude-read-gate.js";

const scope = JSON.parse(Buffer.from(process.argv[2] ?? "", "base64").toString("utf8")) as ReadGateScope;
const ask = JSON.parse(readFileSync(0, "utf8")) as PermissionAsk;
const answer = readAllowed(scope, ask)
  ? { hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow" } } } : {};
process.stdout.write(JSON.stringify(answer));
