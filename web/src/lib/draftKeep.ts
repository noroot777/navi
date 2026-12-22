// 草稿跨过整页载入（docs/hub.md 6.7）。经 Hub 打开时换一台电脑看是整页打开那一台的页面，内存里的草稿不会跟着，
// 所以离开的那一刻存进 sessionStorage，这个标签页再回到这一台时还给他。键由 machineStorage.ts 按电脑隔开，
// 一台的草稿不会摆到另一台上。直接开在本机上没有「换一台」，照旧刷新即清空。
//
// 只属于这个标签页、只还一次、只还给同一个账号。在途的上传和发送跟着页面一起断，存不下来，走之前由
// leaveGuard 问（DraftStore 登记）。
import { hubMachine } from "./hubMachine.ts";
import type { Draft } from "./DraftStore.tsx";

const KEY = "navi:drafts";

export type KeptDraft = Omit<Draft, "pendingUploads" | "submission" | "reuse" | "textVersion">;

/** 存成的那一串；没有值得存的是 null。`screenshots` 为假时去掉圈画的截图（一张就可能把额度占满）。 */
export function packDrafts(owner: string, drafts: Record<string, Draft>, { screenshots = true } = {}): string | null {
  const kept: Record<string, KeptDraft> = {};
  for (const [key, { pendingUploads: _uploads, submission: _submission, reuse: _reuse, textVersion: _version, ...draft }] of Object.entries(drafts)) {
    const next = screenshots ? draft : { ...draft, screenshot: null };
    if (next.text || next.attachments.length || next.noteIds.length || next.screenshot || next.later || next.prerequisites
      || next.call || next.executor || next.created) kept[key] = next;
  }
  return Object.keys(kept).length ? JSON.stringify({ owner, drafts: kept }) : null;
}

/** 读回来的草稿；不是这个人的、读不懂的都当没有。`version` 给正文发新的版本号（那是这个页面里才有意义的记账）。 */
export function unpackDrafts(raw: string | null, owner: string, version: () => number): Record<string, Draft> {
  if (!raw) return {};
  try {
    const saved = JSON.parse(raw) as { owner?: unknown; drafts?: Record<string, KeptDraft> };
    if (saved.owner !== owner || !saved.drafts) return {};
    return Object.fromEntries(Object.entries(saved.drafts)
      .filter(([, draft]) => typeof draft?.text === "string" && Array.isArray(draft.attachments) && Array.isArray(draft.noteIds))
      .map(([key, draft]) => [key, { ...draft, pendingUploads: [], textVersion: version() }]));
  } catch {
    return {};
  }
}

/** 直接开在本机上时不存。浏览器不让网站存东西时，读 `sessionStorage` 这一下就会抛错。 */
const store = (): Storage | null => (hubMachine && typeof window !== "undefined" ? window.sessionStorage : null);

/** 存下来；放不下就先舍掉截图。回舍掉了什么：没舍（或者没有要存的）是 null，「圈画的截图」，或者整份都没存下。 */
export function keepDrafts(owner: string, drafts: Record<string, Draft>): "screenshots" | "all" | null {
  if (!hubMachine) return null;
  forgetKeptDrafts();
  for (const screenshots of [true, false]) {
    const packed = packDrafts(owner, drafts, { screenshots });
    try {
      if (packed) window.sessionStorage.setItem(KEY, packed);
      return screenshots ? null : "screenshots";
    } catch {
      // 放不下，或者根本不让存：去掉截图再试一次
    }
  }
  return "all";
}

export function keptDrafts(owner: string, version: () => number): Record<string, Draft> {
  try {
    return unpackDrafts(store()?.getItem(KEY) ?? null, owner, version);
  } catch {
    return {};
  }
}

export function forgetKeptDrafts(): void {
  try {
    store()?.removeItem(KEY);
  } catch {
    // 删不掉就留着，下次存的时候会盖掉
  }
}
