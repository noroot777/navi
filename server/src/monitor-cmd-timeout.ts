// 一条交给 cmd 的命令里，有没有真的去调 `timeout`（monitor-spawn-win.ts 起哨兵之前问一次）。
//
// 哨兵的命令没有键盘，`timeout` 发现标准输入不是键盘就立刻退出 —— 拿它隔几秒看一次的循环会变成空转，所以起之前就拒。
//
// 只认**命令位置**上的那个词，引号里的字、别的程序的参数、`rem` 后面的话都不算：`findstr /C:"timeout /t 5" app.log`
// 是在搜这几个字。读不懂的形状（`cmd /c "…"`、`powershell -Command "…"` 里再套一层）一律放行，timeout 自己报的那句错会
// 落进日志。

/** 一个参数：带引号的整段，或者到空白为止。 */
const ARG = String.raw`(?:"[^"]*"|[^\s"])+`;

/** 站在命令前面、但自己不是命令的那些：`@`、`else`、`call`、`if 条件`、`for … do`。 */
const LEAD = new RegExp(String.raw`^(?:[\s@]+|(?:else|call)(?=[\s(@])|if\s+(?:/i\s+)?(?:not\s+)?(?:`
  + String.raw`(?:exist|errorlevel|defined)\s+${ARG}|(?:"[^"]*"|[^\s"=])+\s*==\s*${ARG}|${ARG}\s+(?:equ|neq|lss|leq|gtr|geq)\s+${ARG}`
  + String.raw`)(?=[\s(])|for\s[^(]*\([^)]*\)\s*do(?=[\s(@]))`, "i");

const withoutLead = (text: string): string => {
  let rest = text;
  for (let next = rest.replace(LEAD, ""); next !== rest; next = rest.replace(LEAD, "")) rest = next;
  return rest;
};

/** 按 cmd 自己的规矩切成一条条命令：引号里和 `^` 后面的符号不断句，括号只在命令位置上才是分组。 */
function cmdCommands(line: string): Array<{ text: string; fallback: boolean }> {
  const commands: Array<{ text: string; fallback: boolean }> = [];
  let text = "", quoted = false, depth = 0;
  const cut = (fallback = false) => { commands.push({ text: withoutLead(text).trim(), fallback }); text = ""; };
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (ch === "\n") break;                                      // cmd /c 只跑第一行
    if (ch === '"') quoted = !quoted;
    if (quoted || ch === '"') { text += ch; continue; }
    if (ch === "^") { text += line[i += 1] ?? ""; continue; }
    if (ch === "(" && /\bin\s*$/i.test(text) && /^for\s/i.test(withoutLead(text))) {
      const close = line.indexOf(")", i);                        // for … in (…)：里面是清单，不是命令
      if (close < 0) break;
      text += line.slice(i, close + 1);
      i = close;
    } else if (ch === "(" && !withoutLead(text).trim()) { depth += 1; text = ""; }
    else if (ch === ")" && depth) { depth -= 1; cut(); }
    else if ((ch === "&" && !/[<>]$/.test(text)) || ch === "|") {   // `2>&1` 里的 & 不断句
      if (/^rem(?:\s|$)/i.test(withoutLead(text))) break;        // 注释吃到行尾
      const twice = line[i + 1] === ch;
      cut(twice && ch === "|");
      if (twice) i += 1;
    } else text += ch;
  }
  cut();
  return commands;
}

const TIMEOUT = /^(?:"(?:[^"]*\\)?timeout(?:\.exe)?"|(?:[^\s"]*\\)?timeout(?:\.exe)?)(?=[\s/]|$)/i;

/** 秒数写成变量也算。带着别的参数的不是在等（`timeout 5 npm test` 是另一个同名程序的用法）。 */
const WAIT_ARG = /^(?:\/nobreak|\/t:?|(?:\/t:?)?(?:-?\d+|%[^%\s]+%?))$/i;

export function callsKeyboardTimeout(command: string): boolean {
  return cmdCommands(command).some(({ text, fallback }) => {
    const name = TIMEOUT.exec(text)?.[0];
    if (!name || fallback) return false;                         // 后面跟着 `||`：等不了时自己有退路
    const rest = text.slice(name.length);
    const args = rest.replace(/\d?(?:<|>>?)\s*(?:&\d|"[^"]*"|[^\s"]+)/g, " ").trim().split(/\s+/).filter(Boolean);
    return args.some((arg) => /[\d%]/.test(arg)) && args.every((arg) => WAIT_ARG.test(arg));
  });
}
