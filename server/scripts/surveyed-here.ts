// 给测试里手写的范围补上「查过盘」的答案，不起子进程：真去解一遍软链接，没有的路径就是它自己。
import { realPath } from "../src/executors/agy-scope-gate.js";
import { readLinks } from "../src/executors/disk-survey.js";
import { codexPlan, type CodexPlan } from "../src/executors/codex-paths.js";
import { codexScope, norm, type WriteConfinement } from "../src/executors/write-confine.js";

export function surveyedHere(confine: WriteConfinement): WriteConfinement {
  const input = {
    opens: confine.protectedPaths.map(norm), hidden: confine.hiddenPaths.map(norm), others: [confine.writeRoot, ...confine.readFiles ?? []].map(norm),
  };
  const lines = [...input.opens, ...input.hidden, ...input.others].map((path) => ({ path, real: realPath(path), links: [] }));
  return { ...confine, disk: readLinks(input, lines, "") };
}

/** 再定下给 codex 的那张表，也不起子进程。 */
export const plannedHere = (confine: WriteConfinement, platform: NodeJS.Platform): WriteConfinement & { codex: CodexPlan } =>
  ({ ...confine, codex: codexPlan(codexScope(confine, platform), platform) });
