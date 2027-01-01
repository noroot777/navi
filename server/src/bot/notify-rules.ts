// 「Bot 说完了」要不要弹一条系统通知、正文写什么（docs/bots.md §7「通知」）。只有判断，不碰库、不碰文件；读回合、记账、推送在
// notify.ts。
//
// 一轮弹不弹，只看三样：它说了什么、有没有停下来提问、这一轮是被什么引起的。
//   没说话、也没提问                          不弹
//   停下来提问（ask_question）                弹，正文写那一问
//   这一轮里有用户自己的话（含插进来的）      弹
//   定时到点、自己等的事有了结果、别的        弹
//   只由派出去的任务的回报引起：
//     回报里有任务提问                        弹 —— 任务那条通知说的是「它停下来问了」，Bot 这一句是转来要用户答的、或者告诉他已经代答
//     只有完成、验证没过、失败、审查结论      不弹：这几件各自已经弹过一条，Bot 只是复述。除非它这一句在问用户
// 压缩、清空、整理记忆不开回合，走不到这里。
//
// 「在问用户」认的是字面：回报正文里跟 Bot 说好了要用户拿主意就用问句问（wake.ts FOOTER），这里再认几种不带问号的说法。
// 拿不准就当在问 —— 多弹一条只是多响一声，漏掉一问用户就一直不知道有人在等他。
import { splitBotTaskRefs } from "@navi/shared/bot";
import type { TaskNotifyKind } from "@navi/shared";
import { scrubText } from "../im/scrub.js";

/** 一轮里收下的每一句是谁来的：用户、派出去的任务的回报（带是哪几种事）、别的（定时、哨兵、系统续跑）。 */
export type TurnInput = "user" | "other" | { report: TaskNotifyKind[] };

export interface ReplyTurn {
  inputs: TurnInput[];
  /** 这一轮说的全部话。 */
  said: string;
  /** 停下来提的问。 */
  question: string | null;
}

export function replyRings({ inputs, said, question }: ReplyTurn): boolean {
  if (question?.trim()) return true;
  if (!said.trim()) return false;
  const reports = inputs.flatMap((input) => typeof input === "object" ? [input.report] : []);
  if (!reports.length || reports.length < inputs.length) return true;
  return reports.some((kinds) => kinds.includes("question")) || asksUser(said);
}

const ASKING = /[?？]|告诉我|回复我|答复我|跟我说|回我一[声句下]|要不要|选哪|(?:等|由|请|看|得|要)你来?(?:定|拍板|决定|选|挑|拿主意)|你来(?:定|拍板|决定|选|挑|拿主意)/;

/** 这段话里有没有在问用户。代码、链接里的问号不算。 */
export function asksUser(said: string): boolean {
  return ASKING.test(said
    .replace(/```[\s\S]*?(?:```|$)/g, " ")
    .replace(/`[^`\n]*`/g, " ")
    .replace(/\bhttps?:\/\/[^\s)）\]】」]+/gi, " "));
}

const LEAD_MAX = 140;

/** 回复开头的一两句，去掉 Markdown 记号。`titleOf` 给正文里提到的任务的标题。 */
export function replyLead(said: string, titleOf: (taskId: string) => string | null = () => null): string {
  const named = splitBotTaskRefs(said).map((part) => {
    if (part.kind === "text") return part.text;
    const title = titleOf(part.taskId);
    return title ? `「${title}」` : "";
  }).join("");
  // 脱敏在截断之前：截断会把一段密钥切成认不出来的样子。
  const lines = plainLines(scrubText(named, 20_000));
  let out = "";
  let sentences = 0;
  for (const piece of lines.flatMap((line) => line.match(/[^。！？!?；]+[。！？!?；]*["”」』）)]*|[。！？!?；]+/g) ?? [])) {
    out += out && !/[。！？；：，、]["”」』）]*$/.test(out) ? ` ${piece.trim()}` : piece.trim();
    // 「进展如下：」不算说完一句。
    if (!/[：:]$/.test(out)) sentences += 1;
    if (sentences === 2 || out.length > LEAD_MAX) break;
  }
  const chars = [...out];
  return chars.length > LEAD_MAX ? `${chars.slice(0, LEAD_MAX - 1).join("").trimEnd()}…` : out;
}

/** 去掉 Markdown 记号之后剩下的每一行字（空行不留）。整段都是代码时留着代码。 */
function plainLines(text: string): string[] {
  const prose = linesOf(text.replace(/^[ \t]*(```|~~~)[\s\S]*?(?:^[ \t]*\1[^\n]*$|(?![\s\S]))/gm, ""));
  return prose.length ? prose : linesOf(text.replace(/^[ \t]*(?:```|~~~).*$/gm, ""));
}

const linesOf = (text: string): string[] => text
  .replace(/<!--[\s\S]*?-->/g, "")
  .split("\n").map(plainLine).filter((line) => /[\p{L}\p{N}\p{Extended_Pictographic}]/u.test(line));

function plainLine(line: string): string {
  return line
    // 行首：引用、标题、列表（含勾选框），可能套着几层。
    .replace(/^\s*(?:(?:>|#{1,6}(?=\s)|[-*+](?=\s)|\d{1,3}[.)](?=\s))\s*)+(?:\[[ xX]\]\s+)?/, "")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/<(https?:\/\/[^>\s]+)>/g, "$1")
    .replace(/<\/?[a-z][^>]*>/gi, " ")
    .replace(/`+([^`]*)`+/g, "$1")
    .replace(/(\*{1,3}|~~)(?=\S)(.*?\S)\1/g, "$2")
    .replace(/(?<![\p{L}\p{N}_])(_{1,3})(?=\S)(.*?\S)\1(?![\p{L}\p{N}_])/gu, "$2")
    // 表格：竖线换成空格，分隔那一行（|---|---|）剩不下字，上面滤掉。
    .replace(/^\s*\||\|\s*$/g, "").replace(/\s*\|\s*/g, " ")
    .replace(/\\([\\`*_{}[\]()#+\-.!|>~])/g, "$1")
    .replace(/\s+/g, " ").trim();
}
