// 整理模型的输出：抠出 JSON、按形状逐项核对。不合格就说清哪里不对（原话会喂回给模型重试一次）。
//
// 只认它给得出的东西：事的编号必须是提示词里列过的（或 newN），日子必须是这批回合所在的那几天，
// 时刻必须是 HH:MM。长度给比文风要求宽一点的上限 —— 文风是写给模型的，这里只挡明显写崩的。
import { RETRO_STATES, RETRO_WHO, type RetroState, type RetroWho } from "@navi/shared/retro";

export class RetroOutputError extends Error {}

/** 从模型的回复里抠出第一个完整的 JSON 对象（容忍它包了围栏或前后多说了一句）。 */
export function extractJson(text: string): unknown {
  const fenced = /```(?:json)?\s*\n([\s\S]*?)\n```/.exec(text);
  const body = (fenced ? fenced[1]! : text).trim();
  const start = body.indexOf("{");
  if (start < 0) throw new RetroOutputError("回复里没有 JSON 对象");
  let depth = 0;
  let inString = false;
  for (let i = start; i < body.length; i += 1) {
    const ch = body[i]!;
    if (inString) {
      if (ch === "\\") i += 1;
      else if (ch === "\"") inString = false;
      continue;
    }
    if (ch === "\"") inString = true;
    else if (ch === "{") depth += 1;
    else if (ch === "}" && --depth === 0) {
      try {
        return JSON.parse(body.slice(start, i + 1));
      } catch (error) {
        throw new RetroOutputError(`JSON 解析失败：${(error as Error).message}`);
      }
    }
  }
  throw new RetroOutputError("JSON 对象没有闭合（输出被截断了？）");
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

function text(v: unknown, where: string, max: number, optional = false): string {
  if (optional && (v === undefined || v === null || v === "")) return "";
  if (typeof v !== "string" || !v.trim()) throw new RetroOutputError(`${where} 必须是非空字符串`);
  const t = v.trim();
  if (t.length > max) throw new RetroOutputError(`${where} 太长（${t.length} 字，上限 ${max}）`);
  return t;
}

function nullableText(v: unknown, where: string, max: number): string | null {
  if (v === null || v === undefined || (typeof v === "string" && !v.trim())) return null;
  return text(v, where, max);
}

function time(v: unknown, where: string): string {
  if (typeof v !== "string" || !/^([01]\d|2[0-3]):[0-5]\d$/.test(v.trim())) throw new RetroOutputError(`${where} 必须是 HH:MM`);
  return v.trim();
}

function state(v: unknown, where: string): RetroState {
  if (!(RETRO_STATES as readonly unknown[]).includes(v)) throw new RetroOutputError(`${where} 必须是 ${RETRO_STATES.join(" / ")} 之一`);
  return v as RetroState;
}

function list(v: unknown, where: string, optional = false): unknown[] {
  if (optional && (v === undefined || v === null)) return [];
  if (!Array.isArray(v)) throw new RetroOutputError(`${where} 必须是数组`);
  return v;
}

export type ParsedStep = { time: string; who: RetroWho; text: string; task: string | null };

function steps(v: unknown, where: string, taskRefs: ReadonlySet<string> | null): ParsedStep[] {
  const raw = list(v, where);
  if (!raw.length) throw new RetroOutputError(`${where} 至少要有一步`);
  if (raw.length > 10) throw new RetroOutputError(`${where} 步数太多（${raw.length}，每天 2–6 步）`);
  return raw.map((step, i) => {
    const at = `${where}[${i}]`;
    if (!isObj(step)) throw new RetroOutputError(`${at} 必须是对象`);
    if (!(RETRO_WHO as readonly unknown[]).includes(step.who)) throw new RetroOutputError(`${at}.who 必须是 ${RETRO_WHO.join(" / ")} 之一`);
    const task = taskRefs && typeof step.task === "string" && taskRefs.has(step.task) ? step.task : null;
    return { time: time(step.time, `${at}.time`), who: step.who as RetroWho, text: text(step.text, `${at}.text`, 80), task };
  });
}

export type ParsedDecision = {
  event: string; day: string; time: string; who: "you" | "agent";
  decision: string; why: string; instead: string | null; task: string | null;
};

function decision(v: unknown, at: string, events: ReadonlySet<string>, days: ReadonlySet<string> | null, fallbackDay: string, taskRefs: ReadonlySet<string> | null): ParsedDecision {
  if (!isObj(v)) throw new RetroOutputError(`${at} 必须是对象`);
  if (typeof v.event !== "string" || !events.has(v.event)) throw new RetroOutputError(`${at}.event 必须是本次输出里出现过的事`);
  if (v.who !== "you" && v.who !== "agent") throw new RetroOutputError(`${at}.who 必须是 you / agent`);
  let day = fallbackDay;
  if (days) {
    if (typeof v.day !== "string" || !days.has(v.day)) throw new RetroOutputError(`${at}.day 必须是 ${[...days].join("、")} 之一`);
    day = v.day;
  }
  return {
    event: v.event, day, time: time(v.time, `${at}.time`), who: v.who,
    decision: text(v.decision, `${at}.decision`, 80), why: text(v.why, `${at}.why`, 400),
    instead: nullableText(v.instead, `${at}.instead`, 200),
    task: taskRefs && typeof v.task === "string" && taskRefs.has(v.task) ? v.task : null,
  };
}

export type StepItem = {
  event: string; title: string; day: string; gist: string; open: string | null;
  state: RetroState; summary: string; steps: ParsedStep[];
};
export type StepOutput = { skip: true } | { skip: false; items: StepItem[]; decisions: ParsedDecision[] };
/** 模型要求先按词补查候选（列表里没有它要接的那件事）。 */
export type StepLookup = { lookup: string[] };

/**
 * 记步骤那一份的输出。`refs` = 提示词里列过的事的编号；`days` = 这批回合所在的日子；
 * `allowLookup` = 这一轮还能要求补查（每批只给一次）。
 */
export function parseStepOutput(raw: unknown, refs: ReadonlySet<string>, days: ReadonlySet<string>, allowLookup = false): StepOutput | StepLookup {
  if (!isObj(raw)) throw new RetroOutputError("顶层必须是 JSON 对象");
  if (raw.lookup !== undefined) {
    if (!allowLookup) throw new RetroOutputError("这一轮已经补查过了，不能再 lookup：在列出的事里选，没有就另开 newN");
    const terms = list(raw.lookup, "lookup").map((t, i) => text(t, `lookup[${i}]`, 30));
    if (!terms.length || terms.length > 5) throw new RetroOutputError("lookup 要 1–5 个关键词");
    return { lookup: terms };
  }
  if (raw.skip === true) return { skip: true };
  const items = list(raw.items, "items").map((item, i): StepItem => {
    const at = `items[${i}]`;
    if (!isObj(item)) throw new RetroOutputError(`${at} 必须是对象`);
    const event = item.event;
    const fresh = typeof event === "string" && /^new\d+$/.test(event);
    if (typeof event !== "string" || (!fresh && !refs.has(event))) {
      throw new RetroOutputError(`${at}.event 必须是上面列过的事（${[...refs].join("、") || "目前没有"}）或 newN`);
    }
    if (typeof item.day !== "string" || !days.has(item.day)) throw new RetroOutputError(`${at}.day 必须是 ${[...days].join("、")} 之一`);
    return {
      event,
      title: fresh ? text(item.title, `${at}.title`, 60) : text(item.title, `${at}.title`, 60, true),
      day: item.day,
      gist: text(item.gist, `${at}.gist`, 160),
      open: nullableText(item.open, `${at}.open`, 300),
      state: state(item.state, `${at}.state`),
      summary: text(item.summary, `${at}.summary`, 800),
      steps: steps(item.steps, `${at}.steps`, null),
    };
  });
  if (!items.length) throw new RetroOutputError("items 为空：没有可记的就输出 {\"skip\": true}");
  const seen = new Set<string>();
  for (const item of items) {
    const id = `${item.event}@${item.day}`;
    if (seen.has(id)) throw new RetroOutputError(`同一件事同一天（${item.event}，${item.day}）出现了两项，要合成一项`);
    seen.add(id);
  }
  const named = new Set(items.map((item) => item.event));
  const decisions = list(raw.decisions, "decisions", true)
    .map((v, i) => decision(v, `decisions[${i}]`, named, days, "", null));
  return { skip: false, items, decisions };
}

export type ConsolidatedEvent = {
  event: string; title: string; summary: string; state: RetroState;
  gist: string; open: string | null; steps: ParsedStep[];
};
export type ConsolidateOutput = {
  merge: { into: string; from: string[] }[];
  events: ConsolidatedEvent[];
  decisions: ParsedDecision[];
};

/**
 * 每日收口那一份的输出。`refs` = 这天有动静的事（E…）；`earlier` = 这天没动静、但可能是同一件的别的事（P…）。
 * P 只能当合并的 into（这天的哪件其实是它的接续）；收下了别的事的 P 要在 events 里给出这天的经过。
 */
export function parseConsolidateOutput(
  raw: unknown,
  refs: ReadonlySet<string>,
  taskRefs: ReadonlySet<string>,
  day: string,
  earlier: ReadonlySet<string> = new Set(),
): ConsolidateOutput {
  if (!isObj(raw)) throw new RetroOutputError("顶层必须是 JSON 对象");
  const absorbed = new Set<string>();
  const merge = list(raw.merge, "merge", true).map((m, i) => {
    const at = `merge[${i}]`;
    if (!isObj(m) || typeof m.into !== "string" || !(refs.has(m.into) || earlier.has(m.into))) throw new RetroOutputError(`${at}.into 必须是列过的事`);
    const from = list(m.from, `${at}.from`).map((ref) => {
      if (typeof ref !== "string" || !refs.has(ref) || ref === m.into) throw new RetroOutputError(`${at}.from 里只能是这天有动静的、别的事（E…）`);
      if (absorbed.has(ref)) throw new RetroOutputError(`${ref} 被并进了不止一件事`);
      absorbed.add(ref);
      return ref;
    });
    return { into: m.into, from };
  });
  for (const m of merge) if (absorbed.has(m.into)) throw new RetroOutputError(`${m.into} 既被并走又在接收别的事`);
  // 这一天要给出经过的：没被并走的 E，加上收下了别的事的 P。
  const due = new Set([...[...refs].filter((ref) => !absorbed.has(ref)), ...merge.map((m) => m.into).filter((ref) => earlier.has(ref))]);
  const events = list(raw.events, "events").map((e, i): ConsolidatedEvent => {
    const at = `events[${i}]`;
    if (!isObj(e) || typeof e.event !== "string" || !(refs.has(e.event) || earlier.has(e.event))) throw new RetroOutputError(`${at}.event 必须是列过的事`);
    if (absorbed.has(e.event)) throw new RetroOutputError(`${at}：${e.event} 已经并进别的事了，不要再单列`);
    if (!due.has(e.event)) throw new RetroOutputError(`${at}：${e.event} 这天没有动静，只有把这天的事并进它时才给出`);
    return {
      event: e.event,
      title: text(e.title, `${at}.title`, 60),
      summary: text(e.summary, `${at}.summary`, 800),
      state: state(e.state, `${at}.state`),
      gist: text(e.gist, `${at}.gist`, 160),
      open: nullableText(e.open, `${at}.open`, 300),
      steps: steps(e.steps, `${at}.steps`, taskRefs),
    };
  });
  // 收口要把这一天整份理顺：没被并走的事每件都要出现、只出现一次。漏了的那件会一直停在零碎的旧步骤上，
  // 却被当成收完了；重复的会被后一份静默覆盖。
  const listed = new Set<string>();
  for (const e of events) {
    if (listed.has(e.event)) throw new RetroOutputError(`events 里 ${e.event} 出现了不止一次`);
    listed.add(e.event);
  }
  const missing = [...due].filter((ref) => !listed.has(ref));
  if (missing.length) throw new RetroOutputError(`events 漏了 ${missing.join("、")}：没被并走的事、收下了别的事的 P 每件都要给出`);
  // 决策指向并走的那件也认：落库时跟着并进留下的那件。
  const decisions = list(raw.decisions, "decisions", true)
    .map((v, i) => decision(v, `decisions[${i}]`, new Set([...refs, ...due]), null, day, taskRefs));
  return { merge, events, decisions };
}
