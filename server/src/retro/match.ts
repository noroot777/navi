// 找「可能是同一件事」的那几件：记步骤时给模型挑、每日收口时给模型并。
//
// 一个项目的事会越积越多，提示词里只放得下几十件 —— 所以列出来的永远只是一部分，**不能当成全集**：
// 没列出来的那件，模型只能另开一件，同一件事就被拆开了。这里两道手段一起挡：
//   ① 按内容检索：拿这批对话（或这天的经过）的字面，跟项目里**每一件**还在的事比一遍（标题、来龙去脉、
//      每天那句），最像的几件一定进候选 —— 不论它多久没动、挂在哪条任务上；
//   ② 按词补查：模型觉得「这是在接着做以前某件事，但列表里没有」时，回几个关键词（lookup），
//      再按这些词全项目查一遍、补进候选重问一次（batch.ts）。
// 比对用中文二字片段加英文/数字词，不分词、不用向量：只为把「同一件事」捞进候选，挑还是模型挑。
import { and, eq, inArray, isNull } from "drizzle-orm";
import { db } from "../db/index.js";
import { retroEventDays, retroEvents } from "../db/schema.js";

export type IndexedEvent = {
  row: typeof retroEvents.$inferSelect;
  /** 按日子排的每天那句。 */
  gists: { day: string; gist: string }[];
  text: string;
  grams: Set<string>;
};

/** 中文按相邻两个字、其余按词（≥2 个字符），小写。 */
export function grams(text: string): Set<string> {
  const out = new Set<string>();
  for (const run of text.toLowerCase().match(/[\p{Script=Han}]+|[a-z0-9]{2,}/gu) ?? []) {
    if (!/\p{Script=Han}/u.test(run)) out.add(run);
    else if (run.length === 1) continue;
    else for (let i = 0; i + 1 < run.length; i += 1) out.add(run.slice(i, i + 2));
  }
  return out;
}

/** 这个项目里还在的事（没被并走的），连同每天那句。 */
export async function projectIndex(projectId: string): Promise<IndexedEvent[]> {
  const rows = await db.select().from(retroEvents).where(and(eq(retroEvents.projectId, projectId), isNull(retroEvents.mergedInto)));
  if (!rows.length) return [];
  const days = await db.select({ eventKey: retroEventDays.eventKey, day: retroEventDays.day, gist: retroEventDays.gist })
    .from(retroEventDays).where(inArray(retroEventDays.eventKey, rows.map((row) => row.key)));
  const byEvent = new Map<string, { day: string; gist: string }[]>();
  for (const d of days) byEvent.set(d.eventKey, [...byEvent.get(d.eventKey) ?? [], { day: d.day, gist: d.gist }]);
  return rows.map((row) => {
    const gists = (byEvent.get(row.key) ?? []).sort((a, b) => a.day.localeCompare(b.day));
    const text = [row.title, row.summary, ...gists.map((g) => g.gist)].join("\n");
    return { row, gists, text, grams: grams(text) };
  });
}

/** 跟 `text` 最像的几件（至少共有两个片段才算像），最像的在前。 */
export function similarEvents(index: readonly IndexedEvent[], text: string, limit: number, exclude: ReadonlySet<string> = new Set()): IndexedEvent[] {
  const probe = grams(text);
  if (!probe.size) return [];
  return index
    .filter((e) => !exclude.has(e.row.key))
    .map((e) => {
      let shared = 0;
      for (const g of e.grams) if (probe.has(g)) shared += 1;
      return { e, shared, score: shared / Math.sqrt(e.grams.size || 1) };
    })
    .filter((x) => x.shared >= 2)
    .sort((a, b) => b.score - a.score || b.e.row.lastDay.localeCompare(a.e.row.lastDay))
    .slice(0, limit)
    .map((x) => x.e);
}

/** 按模型给的词查：命中的词越多越靠前，一样多的最近动过的在前。 */
export function lookupEvents(index: readonly IndexedEvent[], terms: readonly string[], limit: number): IndexedEvent[] {
  const words = terms.map((t) => t.trim().toLowerCase()).filter(Boolean);
  return index
    .map((e) => {
      const hay = e.text.toLowerCase();
      return { e, hits: words.filter((w) => hay.includes(w)).length };
    })
    .filter((x) => x.hits > 0)
    .sort((a, b) => b.hits - a.hits || b.e.row.lastDay.localeCompare(a.e.row.lastDay))
    .slice(0, limit)
    .map((x) => x.e);
}

/** 几路候选轮流各取一件，去重，凑满 `limit`：哪一路都占不满整份名额、把别的路挤掉。 */
export function interleave<T extends { row: { key: string } }>(routes: readonly (readonly T[])[], limit: number): T[] {
  const out: T[] = [];
  const seen = new Set<string>();
  const cursors = routes.map(() => 0);
  while (out.length < limit) {
    let moved = false;
    routes.forEach((route, i) => {
      while (out.length < limit && cursors[i]! < route.length) {
        const next = route[cursors[i]!++]!;
        if (seen.has(next.row.key)) continue;
        seen.add(next.row.key);
        out.push(next);
        moved = true;
        break;
      }
    });
    if (!moved) break;
  }
  return out;
}
