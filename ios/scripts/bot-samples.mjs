// Bot：头像、两颗点、会话里它特有的那几行。拿电脑端的代码现场算答案，Tests/BotTests.swift 照着对。
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { join } from "node:path";
import { originals } from "./bot-faces.mjs";
import { ROOT, source } from "./shared-source.mjs";

const WAKE = [
  "【派出的任务有了结果】",
  "· 完成：修好登录（项目 navi · 任务 RNaIgCXPLZfi）",
  "  它说：完成：别的（任务 not-this）",
  "· 完成了但验证没过：改样式（任务 a_b-c）说完了",
  "· 失败：（没有标题）（项目 a · 任务 x1）",
  "· 提问：选哪个（甲）（项目 b · 任务 x2）",
  "· 审查结论：过了（任务 x3）",
  "· 别的：不认（任务 x4）",
  `· 失败：编号太长（任务 ${"x".repeat(65)}）`,
].join("\n");

export const botLines = ({ mark, at }) => [
  [
    mark({ t: "user", text: "现在是早上\n定时：每天 9 点\n要做的事：汇总", by: "system", botSchedule: { scheduleId: "s1", at: at(1) }, at: at(1), seq: 1 }),
    mark({ t: "user", text: "人说的带不了", botSchedule: { scheduleId: "s1", at: at(1) } }), mark({ t: "user", text: "没编号", by: "system", botSchedule: { scheduleId: "", at: at(1) } }),
    mark({ t: "system", text: "压缩好了", aside: true, at: at(2), notice: { kind: "context.cut", cut: "compact", trigger: "manual", focus: "接口" } }),
    mark({ t: "system", text: "清空了", at: at(3), notice: { kind: "context.cut", cut: "clear", trigger: "manual" } }), mark({ t: "system", text: "别的", notice: { kind: "alert" } }), mark({ t: "system", text: "坏的", notice: "context.cut" }),
    mark({ t: "user", text: WAKE, by: "system", at: at(4) }),
  ].join("\n"),
];

/** 带界面的文件 node 跑不了，只把里面那一段规则摘出来跑。 */
function piece(file, pattern) {
  const [, found] = pattern.exec(readFileSync(join(ROOT, file), "utf8")) ?? [];
  if (!found) throw new Error(`${file} 里找不到 ${pattern}`);
  return found;
}
const run = (code, name) => new Function(`${stripTypeScriptTypes(code)}\nreturn ${name};`)();

export async function botSamples({ task, ago, NOW, mark, at }) {
  const { composeAvatar, avatarParts } = await source("web/src/bot/avatarCompose.ts");
  const { busyBots } = await source("web/src/workspace/railModel.ts");
  const { unreadBotIds, botReadMark, seenThroughMark } = await source("web/src/bot/botUnread.ts");
  const { splitBotTaskRefs, BOT_WAKE_ORIGIN, BOT_WAKE_PLACEHOLDER } = await source("shared/src/bot.ts");
  const { BOT_SCHEDULE_TASK_LABEL } = await source("shared/src/bot-schedule.ts");

  const faces = originals(), parts = faces.map(({ svg }) => avatarParts(svg));
  const avatars = [...faces.map(({ name }) => name), "Xia", "ZHOU", "k3v9q2m7xa", "0000000000", "7hd02kslq9", "abcdefghij", "小助手", "😀Bot", " ", "É"].map((seed) => {
    const key = seed.toLowerCase();
    return { seed, svg: faces.find(({ name }) => name === key)?.svg ?? composeAvatar(key, parts) };
  });

  // —— 谁在干活、谁说完了没人看 ——
  const names = ["答着", "排着", "闲着", "派的在跑", "派的在排队", "派的归档了", "派的完了", "团队在跑", "派的再派"];
  const bots = names.map((name, i) => ({ id: `b${i}`, name, taskId: `c${i}`, conversationStatus: ["running", "queued"][i] ?? "done", lastReplyAt: [null, ago(3), ago(2), ago(1)][i % 4] }));
  const lead = task({ id: "lead9", mode: "team", status: "idle", dispatchedBy: "c7" });
  const tasks = [
    task({ dispatchedBy: "c3", status: "running" }), task({ dispatchedBy: "c4", status: "queued" }), task({ dispatchedBy: "c5", status: "running", archived: true }), task({ dispatchedBy: "c6" }),
    lead, task({ parentId: lead.id, status: "running" }), task({ id: "mid", dispatchedBy: "c8" }), task({ dispatchedBy: "mid", status: "running" }), task({ status: "running" }), task({ dispatchedBy: "c2", status: "awaiting_review" }),
  ];
  const reads = { c1: botReadMark(bots[1]), c2: { event: "x", round: Date.parse(ago(2)) - 1 }, c5: seenThroughMark(ago(3)), c6: seenThroughMark(ago(1)) };
  const busy = busyBots(bots, tasks), unread = unreadBotIds(bots, reads);

  // —— 会话里那几行 ——
  const wakeReports = run(piece("web/src/bot/botFeedParts.tsx", /(const WAKE_HEAD[\s\S]*?function wakeReports[\s\S]*?\n\})/).replace("export ", ""), "wakeReports");
  const cutLabel = run(`function label(notice) { ${piece("web/src/bot/botFeedParts.tsx", /(const label = [^;]*;)/)} return label + (notice.focus ? \` · \${notice.focus}\` : ""); }`, "label");
  const dayLabel = run(piece("web/src/bot/BotTaskCard.tsx", /(function dayLabel[\s\S]*?\n\})/), "dayLabel");
  const today = new Date(NOW);

  return {
    avatars,
    rail: { bots, tasks, reads: { owner: "我", rev: 3, reads }, busy: bots.filter(({ id }) => busy.has(id)).map(({ id }) => id), unread: bots.filter(({ id }) => unread.has(id)).map(({ id }) => id) },
    wakes: [WAKE, "【派出的任务有了结果】", "派出的任务有了结果"].map((text) => ({ text, reports: wakeReports(text) })),
    cuts: ["compact", "clear"].flatMap((cut) => ["auto", "manual"].flatMap((trigger) => [undefined, "接口改动"].map((focus) => ({ notice: { cut, trigger, focus }, label: cutLabel({ cut, trigger, focus }) })))),
    days: ["2026-12-30", "2026-12-29", "2026-12-28", "2026-01-05", "2025-12-30"].map((day) => ({ text: day, value: dayLabel(day, today) })),
    now: today.toISOString(),
    refs: ["[[task:RNaIgCXPLZfi]] 好了", "一条 [[task:a_b-c]]、两条[[task:x]]。", "[[task:]] [[task:a b]] [task:c]", `[[task:${"x".repeat(65)}]]`, "[[[task:y]]]"].map((text) => ({ text, ids: splitBotTaskRefs(text).flatMap((part) => part.kind === "task" ? [part.taskId] : []) })),
    label: BOT_SCHEDULE_TASK_LABEL, wakeOrigin: BOT_WAKE_ORIGIN, wakeText: BOT_WAKE_PLACEHOLDER,
    talk: [
      mark({ t: "user", text: "派一条", at: at(0), seq: 1 }), mark({ t: "agent", seq: 2, turnStartedAt: at(0), at: at(1) }), "派出去了：", "", "[[task:x1]]", "", mark({ t: "agentEnd", at: at(2), seq: 3, turnStartedAt: at(0) }),
      ...botLines({ mark, at }),
    ].join("\n"),
  };
}
