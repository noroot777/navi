// 同一份正文按先后问很多次「到这儿为止切得动吗」（stableBlockBoundary）。每问一次都要从上一刀起整个解析一遍，
// 一段写了很久没换段、中间又夹着上千步的，一步一步问就是步数乘长度：1 MB 的一条要十几秒。
//
// 靠的是一条：到后面某处为止整截都还是没写完的一块（切不动），那么停在它前面、那一行是什么已经定了的地方，也切不动。
// 所以切不动时往后探一步，探着了中间那些就不用再解析，下一步迈两倍；探过了头再折半找回来。
// 只有链接定义不守这一条（它的标题能跨行，写到一半时算两块），探到整截是一条定义的不拿来作数。
import { stableCut } from "../markdown-images.ts";

/** 记号后面的字，再长也只看这么多。 */
const HEAD = 1_000;

/**
 * 这半行后面再来什么字，都改不了它在块结构里是什么。空行、写完的整行也算。
 * 宁可说没定：说没定只是多解析一次，说定了却没定会切错。
 */
export function lineSettled(line: string): boolean {
  let rest = line.replace(/^[ \t]+/, "");
  if (!rest) return true;
  for (;;) {
    // 可能是分隔线、标题底线、表格的分隔行、围栏、列表记号，还差几个字才看得出来。
    if (/^(?:[-_*=+|:~ \t]*|#+|\d+[.)]?|`{3,}[^`]*|`+)$/.test(rest)) return false;
    if (/^#{1,6}[ \t]/.test(rest)) return true;
    const marker = /^(?:>[ \t]*|[-+*][ \t]+|\d{1,9}[.)][ \t]+|\[\^[^\]\\\s]+\]:[ \t]*)/.exec(rest);
    if (!marker) break;
    rest = rest.slice(marker[0].length);
    if (!rest) return false;
  }
  if (rest.startsWith("[^")) return /^\[\^[^\]\\]*(?:[ \t]|\][^:])/.test(rest);
  // 标签自己占一行才是 HTML 块，后面跟着字的不是；注释和声明一开头就定了。
  if (rest.startsWith("<")) return /^<(?:[^A-Za-z/!?]|!--|\?|![A-Za-z]|[^<>"']*>[ \t]*[^ \t])/.test(rest);
  return true;
}

/** `ends`：要问到哪几处，按先后。回来的函数问「从 `start` 到 `end` 这一截」，`end` 是其中一处。 */
export function eventCuts(text: string, ends: readonly number[]): (start: number, end: number) => number {
  const stops = [...new Set(ends)];
  // 每一处落在哪一行上。
  const lineAt = new Map<number, number>();
  const indexOf = new Map<number, number>();
  let scanned = 0, line = 0;
  for (const [index, end] of stops.entries()) {
    for (; scanned < end; scanned += 1) if (text[scanned] === "\n" || text[scanned] === "\r") line = scanned + 1;
    lineAt.set(end, line);
    indexOf.set(end, index);
  }
  let from = -1;
  /** 从 `from` 到这儿都切不动；`over` = 知道靠不住的最早一处；`step` = 下一次往后探几处。 */
  let sure = 0, over = stops.length, step = 1;
  let known = new Map<number, ReturnType<typeof stableCut>>();
  const measure = (end: number) => {
    let found = known.get(end);
    if (!found) known.set(end, found = stableCut(text.slice(from, end)));
    return found;
  };

  return (start, end) => {
    if (start !== from) { from = start; sure = start; over = stops.length; step = 1; known = new Map(); }
    const head = Math.max(from, lineAt.get(end) ?? 0);
    // 一行只会是一块。
    if (head === from && !/\s/.test(text[from] ?? " ")) return 0;
    if (end <= sure && lineSettled(text.slice(head, Math.min(end, head + HEAD)))) return 0;
    const { cut } = measure(end);
    const here = indexOf.get(end);
    if (cut || end < sure || here === undefined) return cut;
    const probe = Math.min(here + step, here + Math.floor((over - here) / 2) || here, stops.length - 1);
    if (probe <= here) return 0;
    const ahead = measure(stops[probe]!);
    if (ahead.cut || ahead.definition) { over = probe; step = Math.max(1, step >> 1); }
    else { sure = stops[probe]!; step *= 2; }
    return 0;
  };
}
