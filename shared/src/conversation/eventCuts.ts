// 同一份正文按先后问很多次「到这儿为止切得动吗」（stableBlockBoundary）。每问一次都要从上一刀起整个解析一遍，
// 一段写了很久没换段、中间又夹着上千步的，一步一步问就是步数乘长度：1 MB 的一条要十几秒。
//
// 靠的是一条：到后面某处为止整截都还是没写完的一块（切不动），那么停在它前面的整行上，也切不动。所以切不动时
// 往后探一步，探着了中间那些就不用再解析，下一步迈两倍；探过了头再折半找回来。
import { stableBlockBoundary } from "../markdown-images.ts";

/** 停在这样的半行上，后面再来什么字都改不了它是什么：缩进和记号后面已经写出字来了。空行、写完的整行也算。 */
const SETTLED_LINE = /^[ \t]*(?:$|(?:(?:[-*+>]|\d{1,9}[.)]|#{1,6})[ \t]+|\|[ \t]*)*\p{L})/u;
/** `[a]: b` 和脚注能被后面几行改写成别的，有它们的正文不走近路。 */
const DEFINITION = /^[ \t>*+\-\d.)]*\[(?:[^\]\\]|\\[\s\S])+\]:/m;

/** `ends`：要问到哪几处，按先后。回来的函数问「从 `start` 到 `end` 这一截」，`end` 是其中一处。 */
export function eventCuts(text: string, ends: readonly number[]): (start: number, end: number) => number {
  const stops = [...new Set(ends)];
  const indexOf = new Map(stops.map((end, index) => [end, index]));
  const direct = DEFINITION.test(text);
  let from = -1;
  /** 从 `from` 到这儿都切不动；`over` = 知道切得动的最早一处；`step` = 下一次往后探几处。 */
  let sure = 0, over = stops.length, step = 1;
  let known = new Map<number, number>();
  const measure = (end: number) => {
    let cut = known.get(end);
    if (cut === undefined) known.set(end, cut = stableBlockBoundary(text.slice(from, end)));
    return cut;
  };
  const settled = (end: number) => SETTLED_LINE.test(text.slice(Math.max(from, text.lastIndexOf("\n", end - 1) + 1, text.lastIndexOf("\r", end - 1) + 1), end));

  return (start, end) => {
    if (start !== from) { from = start; sure = start; over = stops.length; step = 1; known = new Map(); }
    if (end <= sure && settled(end)) return 0;
    const cut = measure(end);
    const here = indexOf.get(end);
    if (cut || direct || end < sure || here === undefined) return cut;
    const probe = Math.min(here + step, here + Math.floor((over - here) / 2) || here, stops.length - 1);
    if (probe <= here) return 0;
    if (measure(stops[probe]!)) { over = probe; step = Math.max(1, step >> 1); }
    else { sure = stops[probe]!; step *= 2; }
    return 0;
  };
}
