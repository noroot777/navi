// 带执行过程的会话在手机上排成什么样：一回合露在外面的是哪几句、收进过程里的是哪几句、哪几行过程，
// 由网页那套排法现算，Swift 那边（Tests/ProcessTests.swift）拿电脑给手机的那份回答排一遍，照着对。
import { source } from "./shared-source.mjs";

const START = Date.parse("2026-12-30T10:00:00.000Z");
const plain = (text) => text.replace(/[ \t\n\r]/g, "");

/** 每次一样的随机数。 */
function dice(seed) {
  let state = seed + 0x6d2b79f5;
  return (count) => {
    state = Math.imul(state ^ (state >>> 15), state | 1);
    state ^= state + Math.imul(state ^ (state >>> 7), state | 61);
    return ((state ^ (state >>> 14)) >>> 0) % count;
  };
}

const PROSE = ["先看看。\n\n", "改这里。\n\n", "分两步：\n\n- 甲\n- 乙\n\n", "```sh\nls\n\npwd\n```\n\n", "😀 跑一遍\r\n\r\n", "# 结论\n\n", "好了。\n\n"];
const STEPS = [
  { kind: "tool", name: "Bash", detail: JSON.stringify({ command: "npm test" }) }, { kind: "tool", name: "Read", detail: JSON.stringify({ file_path: "/repo/a.ts" }) },
  { kind: "tool", name: "mcp__navi__complete_task", detail: "{}" }, { kind: "thinking", text: "想一想" }, { kind: "error", message: "上游在重试", level: "notice", affectsTurn: false },
  { kind: "error", message: "进程异常退出" },
];

/** 一条会话的两份落盘内容，照服务端写的样子一笔笔写。`open` = 最后一回合还在跑。 */
function talk(roll, open) {
  let md = "", seq = 0, clock = 0, turn = "", prose = null, last = null;
  const trace = [], turnEnds = {};
  const now = () => new Date(START + (clock += 1) * 1000).toISOString();
  const line = (value) => { prose = null; md += `\n\x1e${JSON.stringify(value)}\n`; };
  const step = (event) => trace.push({ at: now(), turnStartedAt: turn, seq: seq++, textAt: last, event });
  const say = (text) => {
    if (!prose) { line({ t: "agent", seq, turnStartedAt: turn, at: now() }); prose = { seq: seq++, offset: 0 }; }
    md += text;
    prose.offset += text.length;
    last = { ...prose };
  };
  const turns = 1 + roll(4);
  let monitor = 0;
  for (let round = 0; round < turns; round += 1) {
    if (round || roll(2)) {
      if (monitor && roll(3)) {
        const body = `【哨兵事件】哨兵「构建」（monitorId=m${monitor}）\nEXIT=0`;
        line({ t: "user", agent: "claude", text: body, by: "system", at: now(), seq: seq++, turnStartedAt: null, monitorWake: { version: 1, events: [{ kind: "ended", monitorId: `m${monitor}`, source: "哨兵「构建」", body: "EXIT=0" }], omittedEvents: 0 } });
      } else line({ t: "user", agent: "claude", text: `第 ${round} 句`, at: now(), seq: seq++, turnStartedAt: null });
    }
    turn = now();
    last = null;
    for (let left = roll(9); left > 0; left -= 1) {
      switch (roll(12)) {
        case 0: line({ t: "system", text: "预约了审查", aside: true, at: now(), seq: seq++, turnStartedAt: turn }); break;
        case 1: line({ t: "agent", seq: seq++, turnStartedAt: turn, deleted: true }); break;
        case 2: step({ kind: "tool", name: "mcp__navi__start_monitor", detail: JSON.stringify({ command: "sleep 9" }), monitorId: `m${monitor += 1}` }); break;
        case 3: if (!roll(4)) step({ kind: "plan", id: `plan-${round}`, text: "# 计划\n\n1. 先改", status: "complete" }); break;
        case 4: case 5: case 6: case 7: say(PROSE[roll(PROSE.length)]); break;
        default: step(STEPS[roll(STEPS.length)]);
      }
    }
    if (open && round === turns - 1) break;
    turnEnds[turn] = now();
    line({ t: "agentEnd", at: turnEnds[turn], seq: seq++, turnStartedAt: turn });
  }
  const session = {
    id: "s", taskId: "t", role: "single", agentType: "claude", executor: "claude", startedAt: new Date(START).toISOString(), turnStartedAt: turn,
    endedAt: open ? null : turnEnds[turn], exitStatus: open ? null : 0, turnOutcomes: Object.fromEntries(Object.keys(turnEnds).map((at) => [at, "completed"])), turnInterruptions: {}, turnEnds,
  };
  return { session, output: md, trace };
}

export async function processSamples() {
  const { processOutline } = await source("server/src/task-process/outline.ts");
  const { buildConversationItems } = await source("shared/src/conversation/conversationModel.ts");
  const { foldMonitorWakes } = await source("shared/src/conversation/monitorWakeTurns.ts");
  const { blockAcross } = await source("shared/src/markdown-images.ts");
  const { turnLayout } = await source("shared/src/conversation/turnLayout.ts");
  return Array.from({ length: 400 }, (_, seed) => {
    const open = seed % 3 === 0;
    const one = talk(dice(seed), open);
    const persisted = [one], sessions = [one.session];
    const { turns } = processOutline({ persisted, sessions, status: open ? "running" : "done", drafting: () => null });
    const shown = foldMonitorWakes(buildConversationItems(persisted, sessions, [])).flatMap((item) => {
      if (item.kind === "user") return item.bySystem ? [] : [{ said: plain(item.text), lines: [] }];
      if (item.kind !== "agent") return [];
      const { fold } = turnLayout(item.segments, { live: !item.endedAt });
      const text = item.segments.map((segment) => segment.markdown).join("");
      // 切点落在一块中间，那一块整个留在外面（web/src/components/markdownLayout.ts）。
      const cut = fold ? blockAcross(text, fold.offset)?.[0] ?? fold.offset : 0;
      const process = turns.find((turn) => turn.at === item.at && turn.endedAt === (item.endedAt ?? null));
      const lines = process?.lines.map((line) => line.plan ?? line.text) ?? [];
      const said = plain(text.slice(cut));
      return said || lines.length ? [{ said, lines }] : [];
    });
    return { session: one.session, output: one.output, reply: { cursor: "x", keep: 0, lines: 0, turns, waiting: null }, shown };
  });
}
