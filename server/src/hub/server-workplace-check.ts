// `navi hub init --workplace server` 时的缺件检查（docs/hub.md 10.1）：在这台服务器上干活要 agent CLI、git、
// 终端组件，Linux 服务器版的包里一样都不带。逐项查、缺什么当场说清影响和补法，**不拦着装** —— 第一期
// 这种用法「能装、能起、能登录，不保证能干活」。
import { accessSync, constants } from "node:fs";
import { delimiter, join } from "node:path";
import { nodePty } from "../terminal-pty-module.js";

export type MissingPiece = { name: string; impact: string; fix: string };

/** 只查 PATH 上有没有这个可执行文件，不去跑它（跑 agent CLI 可能卡在登录提示上）。 */
function onPath(bin: string, path = process.env.PATH ?? ""): boolean {
  return path.split(delimiter).filter(Boolean).some((dir) => {
    try {
      accessSync(join(dir, bin), constants.X_OK);
      return true;
    } catch {
      return false;
    }
  });
}

const AGENT_CLIS = ["claude", "codex"];

export function serverWorkplaceGaps(): MissingPiece[] {
  const gaps: MissingPiece[] = [];
  if (!AGENT_CLIS.some((bin) => onPath(bin))) {
    gaps.push({
      name: `agent CLI（${AGENT_CLIS.join("、")} 一个都没找到）`,
      impact: "没法跑任务",
      fix: "管理员自己全局安装（例如 npm install -g @anthropic-ai/claude-code），装到 navi 这个系统用户的 PATH 里；各账号的 CLI 配置目录照多人模式隔离",
    });
  }
  if (!onPath("git")) {
    gaps.push({ name: "git", impact: "建项目、worktree、验收合并都要它", fix: "apt install git（或 dnf install git）" });
  }
  try {
    nodePty();
  } catch {
    gaps.push({
      name: "终端组件（node-pty）",
      impact: "网页终端和常用命令用不了",
      fix: "这个安装包不带终端组件，第一期没有补法：界面上终端入口会灰掉，其余照常",
    });
  }
  return gaps;
}
