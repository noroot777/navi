// test-bot-monitor.ts 里 Windows 那份范围怎么从查盘的答案算出来（executors/command-confine-win-policy.ts）：算的时候一次都不碰盘，
// 没答上来的不放行、也不漏拒。答案是编的，所以在哪个系统上都跑；真盘、真共享的在 bot-monitor-win-scope-cases.ts。
import assert from "node:assert/strict";
import { readSurvey, type SurveyLine } from "../src/executors/disk-survey.js";
import { commandAsks, windowsCwdProblem, windowsScope, windowsUnreadable } from "../src/executors/command-confine-win-policy.js";
import { botMonitorNote, BOT_MONITOR_NOTE } from "../src/bot/monitor.js";
import { norm, type WriteConfinement } from "../src/executors/write-confine.js";

const HOME = "C:/Users/me/bot";
/** 在盘上的一处。 */
const at = (path: string, real = path, dir = true): SurveyLine => ({ path, real, there: true, numbered: true, dir });
/** 核清了的隐藏目录，拒读写在 `edge`。 */
const hid = (path: string, real = path, edge = real): SurveyLine => ({ path, real, there: true, numbered: true, edge });
const pair = (open: string, hidden: string, tails: string[] | null = [], inside: string[] = []): SurveyLine => ({ open, hidden, tails, inside });
const users = commandAsks("")[0]!.replace(/\\/g, "/");

function confineOf(opens: string[], hidden: string[], lines: SurveyLine[], readFiles: string[] = []): WriteConfinement {
  const base = [at(HOME), at(users, "C:/Users")];
  return { writeRoot: HOME, protectedPaths: opens, hiddenPaths: hidden, readFiles, disk: readSurvey({ opens: opens.map(norm), hidden: hidden.map(norm), others: [] }, [...base, ...lines], "没回应") };
}

export function runWindowsPolicyCases(): void {
  // 连不上的可见项目：别的照挂，它不进名单，也告诉 Bot。
  const dead = confineOf(["D:/work", "\\\\off\\s\\x", "Z:\\m"], ["D:/work/in", "D:/gone/deep/h"], [
    at("D:/work", "D:/Work"), hid("D:/work/in", "D:/Work/in"), hid("D:/gone/deep/h", "D:/gone/deep/h", "D:/gone"),
    pair("D:/work", "D:/work/in", ["/in"], ["D:/Work/in"]), pair("D:/work", "D:/gone/deep/h"),
  ]);
  assert.deepEqual(windowsScope(dead, ""), { readable: ["C:\\Users\\me\\bot", "D:\\Work"], denied: ["C:\\Users", "D:\\Work\\in", "D:\\gone"] });
  const note = botMonitorNote(dead);
  assert.ok(note.startsWith(BOT_MONITOR_NOTE) && note.includes("//off/s/x、Z:/m：没回应") && !note.includes("D:/work"), note);
  assert.equal(botMonitorNote({ ...dead, disk: undefined }), BOT_MONITOR_NOTE, "别的系统上只有那一句");

  // 连得上的共享、映射盘也不进名单，隐藏目录在网络上的不用写。
  const far = confineOf(["//nas/s/x", "Z:/m", "D:/work"], ["//nas/s/h", "Y:/h"], [
    at("//nas/s/x"), at("Z:/m", "//nas/s/m"), at("D:/work"), hid("//nas/s/h"), hid("Y:/h", "//nas/s/y"),
    ...["//nas/s/x", "Z:/m", "D:/work"].flatMap((open) => [pair(open, "//nas/s/h"), pair(open, "Y:/h")]),
  ]);
  assert.deepEqual(windowsScope(far, ""), { readable: ["C:\\Users\\me\\bot", "D:\\work"], denied: ["C:\\Users"] });
  assert.deepEqual(windowsUnreadable(far).map(({ path }) => path), ["//nas/s/x", "Z:/m"]);

  // 映射盘上的隐藏目录跟项目的关系核不清（服务器不给编号），可它在网络上是清楚的：项目全关，照挂。
  assert.deepEqual(windowsScope(confineOf(["D:/work"], ["Y:/h"], [at("D:/work"), hid("Y:/h", "//nas/s/y")]), ""), { readable: ["C:\\Users\\me\\bot"], denied: ["C:\\Users"] });

  // 用共享写法登记的隐藏目录，其实套在本机项目里：按它在项目里的位置拒。
  const alias = confineOf(["D:/work"], ["//pc/d$/work/in"], [at("D:/work"), hid("//pc/d$/work/in"), pair("D:/work", "//pc/d$/work/in", ["/in"], ["D:/work/in"])]);
  assert.deepEqual(windowsScope(alias, "").denied, ["C:\\Users", "D:\\work\\in"]);

  // 没答上来的隐藏目录：网络上的，项目全关、照挂；盘符开头的（没接上，或者映射到连不上的主机）不许挂，只说是哪个盘。
  const silent = confineOf(["D:/work"], ["//off/s/h"], [at("D:/work")]);
  assert.deepEqual(windowsScope(silent, "").readable, ["C:\\Users\\me\\bot"]);
  assert.throws(() => windowsScope(confineOf(["D:/work"], ["E:/secret-name"], [at("D:/work")]), ""), (error: Error) => /E: 盘上.*没接上/.test(error.message) && !error.message.includes("secret-name"));
  // 子进程一个字都没答，或者压根没查过：不许挂。
  assert.throws(() => windowsScope({ ...dead, disk: readSurvey({ opens: [], hidden: [], others: [] }, [], "没回应") }, ""), /没有挂/);
  assert.throws(() => windowsScope({ ...dead, disk: undefined }, ""), /没查过/);

  // 不在盘上的开口不写；整个盘登记成项目的写成盘根。
  const root = confineOf(["D:", "D:/nope"], [], [at("D:"), { path: "D:/nope", real: "D:/nope", there: false, numbered: false, dir: false }, at("C:/Users/me/.gitconfig", undefined, false)], ["C:/Users/me/.gitconfig", "C:/Users/me/none"]);
  assert.deepEqual(windowsScope(root, "").readable, ["C:\\Users\\me\\bot", "D:\\", "C:\\Users\\me\\.gitconfig"]);

  // PATH：映射盘上的、连不上的、是文件的、跟读不到的项目有包含关系的，都不放。
  const path = ["Z:\\tools", "Y:\\tools", "D:\\a.exe", "D:\\kit\\bin", "D:\\side\\bin", "D:\\shut\\tool", "D:\\over", "D:\\work\\in\\bin", "\\\\nas\\s\\bin"].join(";");
  const tools = confineOf(["D:/work", "D:/shut", "D:/side/shut", "D:/over/shut"], ["D:/work/in"], [
    at("D:/work"), hid("D:/work/in"), pair("D:/work", "D:/work/in", ["/in"], ["D:/work/in"]),
    at("Z:/tools", "//nas/s/tools"), at("D:/a.exe", undefined, false),
    ...["D:/kit/bin", "D:/side/bin", "D:/shut/tool", "D:/over", "D:/work/in/bin"].map((dir) => at(dir)),
  ]);
  assert.deepEqual(windowsScope(tools, path).readable, ["C:\\Users\\me\\bot", "D:\\work", "D:\\kit\\bin", "D:\\side\\bin", "D:\\kit"]);

  // 工作目录：问过、在本机盘上才用。
  assert.equal(windowsCwdProblem(dead, "D:\\work"), null);
  assert.match(windowsCwdProblem(dead, "\\\\off\\s\\x")!, /连不上/);
  assert.match(windowsCwdProblem(far, "Z:\\m")!, /不通网络/);
}
