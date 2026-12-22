// 前端里没带「哪一台电脑」的裸地址（docs/hub.md 6.7）。由 check-conventions.mjs 调用，挂在前端 build 前置。
//
// 一个账号绑了几台电脑时，经 Hub 的每个请求、每个页面地址都要带编号，漏一处在那种用户手里就是一次 409；而只绑
// 一台、或者直接开本机时一切正常，靠用是用不出来的，所以在这里按写法拦。编号由 web/src/lib/hubMachine.ts 和
// apiClient.ts 的 `apiPath` 统一带上，下面几种写法是绕开了它们：
//   · `/api/…`、`/?…` 的字面量没有直接交给 apiUrl / pageUrl / pushPage / replacePage（拿来比较的不算）；
//   · 直接改地址栏、整页跳转、开新标签、发请求、写进 href / src，用的是站内的裸地址。
// 注释不算；误报时行尾写 `// allow-page-url`。
const EXEMPT = /\/\/\s*allow-page-url/;
const WRAPPED = /(?:\b(?:apiUrl|pageUrl|pushPage|replacePage|startsWith|includes)\(\s*|[!=]==\s*)$/;

const RULES = [
  { re: /(["'`])\/(?:api\/|\?)/g, wrappable: true },
  { re: /\bBASE_URL\b/g, wrappable: true, before: /import\.meta\.env\.$/ },
  { re: /\bhistory\.(?:push|replace)State\s*\(/g },
  { re: /\blocation\.(?:assign|replace)\s*\(\s*(?=["'`]\/)/g },
  { re: /\blocation(?:\.href)?\s*=\s*(?=["'`]\/)/g },
  { re: /\b(?:fetch|EventSource|window\.open)\s*\(\s*(?=["'`]\/)/g },
  { re: /\b(?:href|src|action)=\{?\s*(?=["'`]\/)/g },
];

/** `code` 是抹掉注释的源码，`raw` 是原文（豁免标记在注释里）。返回 `[{ line, text }]`，一行只报一次。 */
export function bareUrlHits(code, raw = code) {
  const lines = raw.split("\n");
  const hits = new Map();
  for (const { re, wrappable, before } of RULES) {
    for (const match of code.matchAll(re)) {
      let head = code.slice(Math.max(0, match.index - 80), match.index);
      if (before) head = head.replace(before, "");
      if (wrappable && WRAPPED.test(head)) continue;
      const line = code.slice(0, match.index).split("\n").length;
      const text = lines[line - 1];
      if (!EXEMPT.test(text)) hits.set(line, text.trim());
    }
  }
  return [...hits].sort(([a], [b]) => a - b).map(([line, text]) => ({ line, text }));
}
