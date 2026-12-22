// 后端代写、占着真人回合的那几种指令（验收冲突交接、审查打回）怎么读。时间线旁注的类型与
// 文案不在这里，在 timelineNoticeCopy.ts。
// 三种来路同一张卡：点验收撞上的、还没验收你让它解的、下游等着开工合不到一起的（server/src/conflict-prompt.ts）。
const CONFLICT_HANDOFF = /^【(验收未通过|还没验收|下游等着开工)\s*·\s*需要你解冲突】/;
const REVIEW_SYSTEM_PROMPT = /^【(?:自由工作流审查未通过|自动(?:验证|审查)未通过|审查未通过)(?:\s*·[^】]+)?】/;
const BRACKET_TITLE = /^【([^】]+)】\s*/;

export function isConflictHandoff(text: string): boolean {
  return CONFLICT_HANDOFF.test(text.trimStart());
}

const CONFLICT_CARDS: Record<string, { title: string; summary: string }> = {
  验收未通过: { title: "验收遇到冲突", summary: "合并已安全回滚，目标分支未改动；请在任务分支解决冲突后重新验收。" },
  还没验收: { title: "你让它解冲突", summary: "目标分支动过之后合不进去了；它在自己的任务分支上解，目标分支不动。" },
  下游等着开工: { title: "和另一条前置的改动合不到一起", summary: "建在它上面的任务等着开工；它在自己的任务分支上解，解完那条任务自动开工。" },
};
/** 冲突交接那张卡的标题和一句话；不是这种消息返回 null。 */
export function conflictCard(text: string): { title: string; summary: string } | null {
  return CONFLICT_CARDS[CONFLICT_HANDOFF.exec(text.trimStart())?.[1] ?? ""] ?? null;
}

export function isReviewSystemPrompt(text: string): boolean {
  return REVIEW_SYSTEM_PROMPT.test(text.trimStart());
}

export function systemPromptTitle(text: string): string {
  const matched = BRACKET_TITLE.exec(text.trimStart());
  return matched?.[1]?.trim() || "系统指令";
}

export function systemPromptBody(text: string): string {
  return text.trimStart().replace(BRACKET_TITLE, "").trim();
}

export function systemPromptSummary(text: string): string {
  const body = systemPromptBody(text);
  const paragraph = body.split(/\n\s*\n/)[0]?.replace(/\s+/g, " ").trim() ?? "";
  return paragraph.length > 180 ? `${paragraph.slice(0, 177)}…` : paragraph;
}

export function conflictFiles(text: string): string[] {
  const section = /冲突文件：\s*\n([\s\S]*?)(?:\n\s*\n请你来解决：|$)/.exec(text)?.[1] ?? "";
  return section.split("\n").map((line) => line.replace(/^\s*-\s*/, "").trim()).filter(Boolean);
}

export function conflictContextEvent(text: string): boolean {
  return /^开始验收[：:]|^验收未完成[：:].*冲突|^冲突交接[：:]|卡在「?合并(?:并清理)?」?这一站/.test(text);
}

/**
 * 「执行者驳回了这一轮意见，现在等你裁定」那条时间线旁注——**只给没有类型的老记录用**；
 * 新记录由服务端标成 `review.dispute`（见 timelineNoticeCopy.ts）。
 *
 * 匹配的是 `server/src/free-review-dispute.ts` 里唯一写它的那一处结尾——那句话把三/四条
 * 出路列了出来。认出它，是为了让这一句留到裁完为止、不被同一回合后来的话盖掉（裁定本身在
 * 回复框顶上那一行，见 free-workflow/DisputeRulingDock.tsx）。
 *
 * 认这句而不是认句首：句首会随「驳回了 / 认可但越界 / 部分驳回」三种形态变，而「现在由你
 * 裁定」是三种共有的收尾。**光靠它还不够**——它只说明这条旁注当时在等裁定，不说明现在还
 * 等着；算不算现在的事由 `openDisputeIn(reviews)` 决定，这里只负责挑中哪一行。
 */
export function pendingDisputeEvent(text: string): boolean {
  return /现在由你裁定[：:]/.test(text);
}
