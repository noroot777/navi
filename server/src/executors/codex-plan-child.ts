// write-confine.ts `planCodex` 在 Linux 上起的子进程：stdin 收范围，到盘上看一遍目录，stdout 回一行定好的权限表。卡住了由那边杀掉。
import { readFileSync } from "node:fs";
import { codexPlan, type CodexScope } from "./codex-paths.js";

process.stdout.write(`${JSON.stringify(codexPlan(JSON.parse(readFileSync(0, "utf8")) as CodexScope, "linux"))}\n`);
