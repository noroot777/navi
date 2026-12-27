// claude 的 PermissionRequest 钩子进程（claude-network-gate.ts 写进那一轮的 `--settings`）：stdin 收一次询问，该放行的在
// stdout 答一句，别的什么都不说。
import { readFileSync } from "node:fs";
import { networkReadAllowed, type NetworkScope, type PermissionAsk } from "./claude-network-gate.js";

const scope = JSON.parse(Buffer.from(process.argv[2] ?? "", "base64").toString("utf8")) as NetworkScope;
const ask = JSON.parse(readFileSync(0, "utf8")) as PermissionAsk;
const answer = networkReadAllowed(scope, ask)
  ? { hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow" } } } : {};
process.stdout.write(JSON.stringify(answer));
