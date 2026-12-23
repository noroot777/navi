// 工具参数落 trace 前的长度闸,各家执行器共用这一份。
//
// 前端按字段挑「读了哪个文件、跑了哪条命令」,所以收短之后**必须仍是完整的 JSON**:整串 JSON
// 从尾巴一刀切掉,排在正文后面的字段(路径、命令说明)就没了,正文自己也因为引号没闭合认不出来 ——
// claude 用 heredoc 写脚本时,执行过程里就只剩一行「参数被截断」。
//
// 收短的只能是正文,**文件身份(路径)一个字都不能动**:前端拿路径说「改了哪个文件」、
// 按路径数「改了几个文件」,路径被裁成同一截前缀,两个文件就被当成一个(深目录 + 满是换行的
// 正文,路径和正文按同一个长度一起被裁)。所以:
//   · 路径类字段(键名以 path / file / dir / uri / url / cwd 结尾,任意层级)原样保留;
//   · 其余字符串按同一个上限收短,上限取放得下的最大值,量的是转义后的长度(满是换行的正文
//     转义后翻倍);
//   · 收到底还放不下(成百上千项的数组)才整串截 —— 截出来的半截 JSON 里,前端只拿引号闭合的
//     路径当文件身份,路径要么完整、要么认不出,不会是一截前缀。
export const MAX_TOOL_DETAIL = 1500;
const MIN_VALUE = 16;
const isIdentityKey = (key: string) => /(path|file|dir|directory|uri|url|cwd)s?$/.test(key.toLowerCase().replace(/[^a-z]/g, ""));

/** 满足 fits 的最大整数;fits 单调,lo 视为总是满足。 */
function largest(lo: number, hi: number, fits: (n: number) => boolean): number {
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (fits(mid)) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

function clipBodies(value: unknown, cap: number, key = ""): unknown {
  if (typeof value === "string") {
    if (isIdentityKey(key) || (value.length <= cap && JSON.stringify(value).length <= cap)) return value;
    const end = largest(0, Math.min(cap, value.length), (n) => JSON.stringify(value.slice(0, n)).length <= cap);
    // 别把一个 emoji 从中间劈开。
    return `${value.slice(0, end).replace(/[\ud800-\udbff]$/, "")}…`;
  }
  // 数组里的元素归属于数组那个键:`Paths: [...]` 里的每一项都是路径。
  if (Array.isArray(value)) return value.map((item) => clipBodies(item, cap, key));
  if (value && typeof value === "object")
    return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, clipBodies(item, cap, name)]));
  return value;
}

const cut = (text: string) => (text.length > MAX_TOOL_DETAIL ? `${text.slice(0, MAX_TOOL_DETAIL - 1)}…` : text);

/** 有的执行器把参数报成一段 JSON 文本(kimi、cursor 的 function.arguments):拆回结构再收。 */
function structured(value: unknown): unknown {
  if (typeof value !== "string" || !/^\s*[{[]/.test(value)) return value;
  try { return JSON.parse(value); } catch { return value; }
}

/** 工具参数 → trace 里的 detail,不超过 MAX_TOOL_DETAIL 字。命令原文这类纯文本照头截。 */
export function toolDetail(params: unknown): string | undefined {
  if (params === undefined || params === null) return undefined;
  try {
    const whole = typeof params === "string" ? params : JSON.stringify(params);
    if (!whole || whole.length <= MAX_TOOL_DETAIL) return whole;
    const value = structured(params);
    if (typeof value === "string") return cut(value);
    const at = (cap: number) => JSON.stringify(clipBodies(value, cap));
    return cut(at(largest(MIN_VALUE, MAX_TOOL_DETAIL, (cap) => at(cap).length <= MAX_TOOL_DETAIL)));
  } catch {
    return undefined;
  }
}
