// 给整理模型的两份提示词：记步骤（每批回合一次）和每日收口（每项目每天一次）。
//
// 事在提示词里用短编号（E1、E2…）指，任务用 T1、T2…：真实 key 是随机串，让模型抄一遍随机串
// 只会多出抄错的机会。编号和真实 key 的对照留在服务端（`RefMap`），校验时一并核对。
import { localTime } from "@navi/shared/retro";
import type { RetroStep } from "@navi/shared/retro";
import type { UnitContent } from "./transcript.js";

/** 文风：两份提示词共用。改这里两边一起变。 */
export const RETRO_STYLE = `## 文风
- 是总结不是摘抄：不贴原话，写成「发生了什么」—— 提了什么要求、查出了什么原因、拿了什么主意（包括否掉了什么、改了方向）、最后成了什么。
- 智能体那边的根因、方案取舍、做到哪、卡在哪同样要写；审查只在发现实质问题或熔断时记一步。
- 用用户看得懂的话：不写函数名、文件路径、提交号、密钥和账号；称呼用户用「你」。
- 一步一句，不超过 40 字；每件事每天 2–6 步，挑关键的，琐碎的不记。
- 关键决策只收拍板了方向、以后会照着走的：定规矩或默认做法、在几条路里选一条或否掉提议、认下代价收窄范围、发现方向错了换做法。例行验收、纯修 bug、一次性小操作都不算。宁缺毋滥。`;

const JSON_RULE = "只输出一个 JSON 对象，不要任何别的文字、不要代码围栏。";

export type ContextEvent = {
  ref: string;
  title: string;
  summary: string;
  state: string;
  lastDay: string;
  lastGist: string;
  /** 这批回合所在那几天，这件事已经记下的那句（没有就不出现）。 */
  dayGists: Record<string, string>;
  /** 比这批回合更晚的那几天各一句（补历史、重整以前某天时才有）。 */
  later: { day: string; gist: string }[];
  /** 按模型给的词补查到的。 */
  found?: boolean;
};

const who = (content: UnitContent) => content.unit.kind === "review" ? "审查结论" : "回合";

function unitBlock(content: UnitContent, index: number, day: (at: string) => string): string {
  const start = content.unit.kind === "turn" ? `${localTime(content.unit.startedAt)}–` : "";
  const lines = [`### ${who(content)} ${index + 1} · ${day(content.unit.at)} ${start}${localTime(content.unit.at)}`];
  for (const text of content.you) lines.push(`【你】${text}`);
  for (const text of content.relayed) lines.push(`【系统转来】${text}`);
  if (content.agent) lines.push(`【智能体】${content.agent}`);
  if (content.review) lines.push(`【审查】${content.review}`);
  return lines.join("\n");
}

export function stepPrompt(input: {
  projectName: string;
  taskTitle: string;
  contents: UnitContent[];
  events: ContextEvent[];
  day: (at: string) => string;
  /** 这批比相关的事的最近进展更早（在补历史）。 */
  history: boolean;
  /** null = 还能补查；给了 = 已经按这几个词查过一次（这一轮不能再查）。 */
  lookedUp: string[] | null;
}): string {
  const days = [...new Set(input.contents.map((content) => input.day(content.unit.at)))];
  const events = input.events.length
    ? JSON.stringify(input.events.map((event) => ({
        ref: event.ref, title: event.title, state: event.state, summary: event.summary,
        lastDay: event.lastDay, lastGist: event.lastGist,
        ...(Object.keys(event.dayGists).length ? { sameDay: event.dayGists } : {}),
        ...(event.later.length ? { later: event.later } : {}),
        ...(event.found ? { found: true } : {}),
      })), null, 1)
    : "（还没有）";
  return `你在给一个软件项目整理「工作回顾」：把做过的活按「事」归档，记下每件事每天的关键经过。

项目：「${input.projectName}」。下面是任务「${input.taskTitle}」里新收尾的几段对话（只有对话正文，工具调用已经剥掉）。

## 这个项目里可能接得上的事
（只是一部分，不是全部：跟这批对话字面最像的、还没了结的、这条任务以前归过的、这几天前后在做的。later = 这批对话之后那几天已经知道的进展。${input.lookedUp ? `found = 按你给的词（${input.lookedUp.join("、")}）查到的${input.events.some((e) => e.found) ? "" : "：一件也没查到"}。` : ""}）
${events}

## 新的对话
${input.contents.map((content, index) => unitBlock(content, index, input.day)).join("\n\n")}

## 要做的
1. 先判断有没有值得记的进展。全是例行确认、没有新信息时，输出 {"skip": true}。
2. 把值得记的步骤归到事上：属于上面某件就用它的 ref；是新的一件就用 "new1"、"new2"…，并给出 title（≤30 字，说清是什么事）。一段长对话里可能干了好几件不相干的事，要拆开；同一件事接着做的要接上，不要另开。
${input.lookedUp ? "   已经补查过一次，这一轮不能再查：上面没有的就另开。" : `   上面没列出来不等于没有：对话明显是在接着做以前的某件事、上面又找不到它时，先别另开，只输出 {"lookup":["关键词",…]}（1–5 个那件事的标题或经过里会出现的词），会按这些词把整个项目查一遍、补进来再问你一次。`}
3. 每项给出：day（只能是 ${days.join("、")} 之一）、这天这件事走到哪的 gist（一句）、还悬着的 open（没有就 null）、state（landed 落地了 / moving 还在推进 / stuck 卡住了 / dropped 放下了）、更新后的 summary（整件事从头到尾 2–4 句：保留原来的来龙去脉，再补上这次的）、steps（这几段里的关键步骤，time 用上面标的时刻）。
4. 顺手标出疑似关键决策放进 decisions（候选，宁缺毋滥，没有就空数组）。
${input.history ? "\n注意：这批对话比上面那些事的最近进展更早（在补历史）。gist、open、steps 只写这批对话那时候的事，别把 later 里后来的结果写进来；summary 按到目前为止的完整经过写（含 later），state 按那件事现在的状态写，不要退回去。\n" : ""}
${RETRO_STYLE}

## 输出
${JSON_RULE}格式：
{"skip":false,"items":[{"event":"E1 或 new1","title":"新事才要","day":"YYYY-MM-DD","gist":"…","open":null,"state":"moving","summary":"…","steps":[{"time":"HH:MM","who":"you|agent|review","text":"…"}]}],"decisions":[{"event":"E1 或 new1","day":"YYYY-MM-DD","time":"HH:MM","who":"you|agent","decision":"定了什么，≤40 字","why":"为什么这么定","instead":"没选的那条路，没有就 null"}]}`;
}

export type ConsolidateEvent = {
  ref: string;
  title: string;
  summary: string;
  state: string;
  /** 之前几天各一句，按日期排。 */
  before: { day: string; gist: string }[];
  /** 之后几天各一句（收的是以前某天时才有）：这件事后来怎样了。 */
  after: { day: string; gist: string }[];
  gist: string;
  open: string | null;
  steps: (Omit<RetroStep, "task"> & { task: string | null })[];
  tasks: { ref: string; title: string; status: string }[];
};

/** 这天没动静、但内容像是同一件的别的事（可能是白天被拆开的那件的早先部分）。 */
export type EarlierEvent = {
  ref: string;
  title: string;
  summary: string;
  state: string;
  firstDay: string;
  lastDay: string;
  lastGist: string;
};

export type ConsolidateCandidate = {
  event: string;
  time: string;
  who: string;
  decision: string;
  why: string;
  instead: string | null;
  task: string | null;
};

export function consolidatePrompt(input: {
  projectName: string;
  day: string;
  events: ConsolidateEvent[];
  earlier: EarlierEvent[];
  candidates: ConsolidateCandidate[];
}): string {
  return `你在给软件项目「${input.projectName}」做 ${input.day} 这一天的「工作回顾」收口。白天整理是一段段对话分开做的，难免把同一件事拆成好几件、步骤记得零碎。现在把这一天理顺。

## 这天有动静的事
${JSON.stringify(input.events, null, 1)}

## 这天没动静、但内容相近的别的事
${input.earlier.length ? JSON.stringify(input.earlier, null, 1) : "（没有）"}

## 白天标出的决策候选
${input.candidates.length ? JSON.stringify(input.candidates, null, 1) : "（没有）"}

## 要做的
1. 合并重复：其实是同一件事、被拆成了几件的，合到一件（merge：into 留下的那件，from 并进去的那几件）。不是同一件的别硬合。
   这天的某件其实是上面「内容相近的别的事」（P…）的接续时，也并过去：into 写那件 P，from 写这天的 E；收下了别的事的 P 要在 events 里给出（写这天的经过）。没收下东西的 P 不要出现在 events 里。
2. 每件留下的事重写：title（需要时改得更准）、summary（整件事从头到尾 2–4 句，before、这天、after 都算上）、state（这件事到目前为止的状态：landed / moving / stuck / dropped，after 里有后来的进展就以后来的为准）、这天的 gist（一句）、open（这天收尾时还悬着的，没有就 null）、steps（这天 2–6 步，按时间，合并重复、删掉琐碎；task 填步骤出自哪条任务的 ref）。gist、open、steps 只写这一天，别把 after 里的结果写进来。并进去的那几件，它们的步骤要并进留下的那件里。
   每件没被并走的 E、每件收下了别的事的 P，都要在 events 里出现且只出现一次。
3. 从候选里挑出真正的关键决策（可以改写得更准；经过里有、候选漏了的也可以补；一条都不够格就给空数组）。每条 decision ≤40 字。

${RETRO_STYLE}

## 输出
${JSON_RULE}格式：
{"merge":[{"into":"E1","from":["E3"]}],"events":[{"event":"E1","title":"…","summary":"…","state":"moving","gist":"…","open":null,"steps":[{"time":"HH:MM","who":"you|agent|review","text":"…","task":"T1"}]}],"decisions":[{"event":"E1","time":"HH:MM","who":"you|agent","decision":"…","why":"…","instead":null,"task":"T1"}]}`;
}

/** 不合格时再问一次：把哪里不对原样告诉它。 */
export function retryPrompt(prompt: string, problem: string): string {
  return `${prompt}\n\n## 上一次的输出不合格\n${problem}\n请改正后重新输出。${JSON_RULE}`;
}
