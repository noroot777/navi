// 顾问这条支线的全部措辞：请顾问看方向的那份任务书，以及结论随修复交接 / 用户选择交给执行者时的那一段。
import { join } from "node:path";
import type { ReviewAdviceTrigger } from "@navi/shared/review-advice";
import {
  ADVICE_CHOICE_LIMITS, ADVICE_DISPATCH_TITLE_LIMIT, REVIEW_ADVICE_CONCLUSION_LABELS, adviceChoiceText, stopsAlone, type ReviewAdviceConclusion,
} from "@navi/shared/review-advice";
import { freeReviewReportPath } from "../free-review-files.js";
import { RUNS_DIR } from "../paths.js";
import { REPLY_KEPT } from "./asked.js";
import type { AdviceMaterials } from "./materials.js";
import type { AdviceRow } from "./store.js";

const WHY: Record<Exclude<ReviewAdviceTrigger, "recurred">, string> = {
  breaker: "同一个问题修过又被审查打回来，照着报告一条条修已经不收敛了。下一次修复开始之前，先由你判断方向。",
  dispute: "执行者不认最近一轮审查意见，两边各执一词。由你判断该听谁的，以及这件事该不该拿去问用户。",
  manual: "用户觉得这条任务的方向可能不对，请你看一眼。",
};

const DISPUTE_CONCLUSIONS = "\n- `unfounded` 审查那条意见本身不成立，执行者说得对（只有看执行者驳回时能用）；"
  + "执行者说错了、该照意见改的，按情况给 `incomplete` 或 `wrong_approach`。";

/** 请顾问看方向。`canDefer` = 执行者在驳回里提了「转独立任务」，选项才能用 deferred。 */
export function advisorPrompt(input: { row: AdviceRow; materials: AdviceMaterials; canDefer: boolean }): string {
  const { row, materials } = input;
  const dispute = row.trigger === "dispute";
  const report = row.runId && row.round !== null ? freeReviewReportPath(row.taskId, row.runId, row.round) : null;
  return `【请你当顾问：判断这条任务的方向】\n`
    + `${WHY[row.trigger as keyof typeof WHY] ?? WHY.manual}\n`
    + `你不是审查者，不用再找新问题；也不是来改代码的。要你看的是：**现在做的，是不是用户要的。**\n\n`
    + `材料（问你这一刻的快照，先读第一份）：\n${materials.files.map((file) => `- ${file.path}\n  ${file.what}`).join("\n")}\n`
    + (report ? `最近一轮审查报告：${report}\n` : "") + "\n"
    + `# 先答需求，再谈实现\n\n`
    + `按顺序想清楚这三个问题，答案都要写进交卷里：\n`
    + `1. 用户真正想得到什么？只看用户自己的原话，别拿审查报告和执行者后来加的目标当需求。\n`
    + `2. 现在的做法是不是在追一个用户没要求的保证？比如「任何情况下都不出错」「能证明每一件都没弄错」。`
    + `反复修不好，常常不是修得不够仔细，而是在证明一件本来就证明不了、用户也没要的事。\n`
    + `3. 需求稍微改一下，这类问题能不能整个消失？想一想：少给一个承诺、换一个简单得多的规则、让用户自己点一下，`
    + `他要的东西还在不在。\n\n`
    + `# 再给一个结论（只能选一个）\n\n`
    + `- \`incomplete\` 没修全：方向对，漏了同类位置。\`sites\` 列出**全部**同类位置，一处都别留给下一轮。\n`
    + `- \`wrong_approach\` 做法不对：用户要的没错，但这个做法走不通。\`alternative\` 写清换成什么做法。\n`
    + `- \`requirement\` 需求该调整：第 2、3 问的答案是「是」「能」。\`next\` 说清怎么调整。\n`
    + `- \`out_of_scope\` 超出本任务范围：成立，但不该在这条任务里做，建议转出去或不做。\n`
    + `- \`undecided\` 判断不了：材料不够或两边都有道理，直说缺什么，别硬凑一个结论。`
    + (dispute ? DISPUTE_CONCLUSIONS : "") + "\n\n"
    + `# 谁来定\n\n`
    + `判据只有一条：**选哪个，用户用起来有没有区别**。有区别就在 \`userImpact\` 里写明是哪一种`
    + `（effect 功能效果、scope 做多做少、risk 数据或安全风险、effort 要用户动手），没有就留空。\n`
    + `没区别的你来定，直接往下走；有区别的，以及 \`requirement\` 和 \`out_of_scope\`，一律由用户定，要写 \`question\`：\n`
    + `- 2–4 个选项，每个写 \`label\`（选什么，${ADVICE_CHOICE_LIMITS.label} 字内）、\`sees\`（你会看到什么变化，${ADVICE_CHOICE_LIMITS.sees} 字内）、`
    + `\`loses\`（你会失去什么，${ADVICE_CHOICE_LIMITS.loses} 字内），再给一个推荐项和一句理由。\n`
    + `- 用户没读过代码。写他打开产品会遇到的事，不写文件、函数、提交、第几轮。\n`
    + `- 选项之间的差别必须是他感觉得到的。「审查不再挑」「判法更严谨」不是好处：那是你们的事，不是他的事。\n`
    + `- 其中至少一个选项要直接回应第 3 问（把那个没人要的保证放掉会怎样），别只在同一个目标下比做法。\n`
    + `- 选了就到此为止、不再改代码的那一项写 \`stop: true\`。\n`
    + `- 要把一部分另开任务的那一项写 \`dispatch\`：\`title\`（${ADVICE_DISPATCH_TITLE_LIMIT} 字内）、\`body\`（完整说明：目标、现状、涉及哪里、怎么算做完；`
    + `接手的看不到这里的任何对话）。用户一选它就挂出来，按一下「派出去」就开工。问题不在本任务的代码里、主分支上就有的，加 \`base: "trunk"\`。\n`
    + (dispute ? `- 每个选项写 \`resolution\`：选它等于哪一档裁定，upheld 让执行者照意见改 / withdrawn 这一轮不改了`
      + `${input.canDefer ? " / deferred 把那几条转成独立任务" : ""}。\n` : "")
    + `\n# 交卷\n\n`
    + `调用 submit_advice(taskId="${row.taskId}", directionToken="<最新【当前方向身份】token>", …)，各字段写法见工具说明；`
    + `被退回就按说明改完再交。交完结束本回合。只有这次调用算数，写在回复里的不算。\n`
    + `这一回合**只读**：不改文件、不提交、不跑会改变状态的命令。不要调用 complete_task / pause_task / ask_question / report_stage / dispute_review。`;
}

const listed = (items: readonly string[]) => items.map((item) => `\n- ${item}`).join("");

/** 顾问说了什么：三问的答案、结论、依据、下一步。交给执行者的两种场合共用。 */
function adviceBody(row: AdviceRow): string {
  const said = row.submission;
  if (!said || !row.conclusion) return "";
  return `顾问的结论：**${REVIEW_ADVICE_CONCLUSION_LABELS[row.conclusion as ReviewAdviceConclusion]}**。${said.summary}\n`
    + `- 用户真正想要的：${said.need}\n`
    + `- 现在有没有在追用户没要求的保证：${said.unrequested}\n`
    + `- 依据：${said.basis}\n`
    + `- 建议怎么做：${said.next}`
    + (said.sites.length ? `\n- 全部同类位置：${listed(said.sites)}` : "")
    + (said.alternative ? `\n- 替代做法：${said.alternative}` : "");
}

const stanceAsk = (row: AdviceRow) => `\n\n**动手之前先表态**：调 respond_advice(taskId="${row.taskId}", adviceId="${row.id}", stance="adopt|partial|reject", summary=…, `
  + `directionToken="<最新【当前方向身份】token>")。你可以拒绝，但要有具体依据：部分采纳或拒绝时写 reason（依据）和 plan（你打算怎么改）。`
  + `表完态接着修，不用等回应，也不用跟顾问来回争。`;

/**
 * 随修复交接附上的那一段；这一轮没问过顾问、或者没问出结果，就是空串（交接与没有顾问时逐字节相同）。
 * 看驳回的也要表态：审查意见已经裁过、不能再驳，顾问给的做法仍然可以不认。
 */
export function repairAdviceSection(row: AdviceRow): string {
  const body = row.overturnedAt ? "" : adviceBody(row);
  if (!body) return "";
  const head = `\n\n【顾问先看过这个问题的方向】（${adviceMark(row)}）\n${row.userNote ? `用户请顾问时写的话：${row.userNote}\n\n` : ""}${body}`;
  // 看驳回、由用户裁的：他的裁定和要点在交接正文里已经有了。
  if (row.trigger === "dispute" && row.decidedBy !== "advisor") return head + carvedNote(row);
  if (row.decidedBy === null) return `${head}\n它判断不了该怎么定，以上只供参考，照报告修。`;
  if (row.decidedBy === "user") return `${head}\n${userPicked(row, false)}`;
  return head + (row.conclusion === "incomplete" ? "\n上面列的位置这一次全部改完。" : "") + (row.stance ? "" : stanceAsk(row));
}

/** 手动请顾问、结论是纯技术的：没有修复交接可以搭，直接派给执行者去做。 */
export function adviceWorkPrompt(row: AdviceRow): string {
  return `【顾问看过这条任务的方向，需要你调整做法】（${adviceMark(row)}）\n${row.userNote ? `用户请顾问时写的话：${row.userNote}\n\n` : ""}${adviceBody(row)}`
    + `\n\n这几处选哪种做法，用户用起来没有区别，所以没有拿去问他，由顾问定。${stanceAsk(row)}`
    + `\n改完并验证后调 complete_task(taskId="${row.taskId}")。`;
}

/** `now` = 这一轮就是他定这件事的那一轮；不是的话，先前选过「到此为止」不能拦住他后来又交代的活。 */
function userPicked(row: AdviceRow, now: boolean): string {
  const choice = row.chosen !== null ? row.question?.choices[row.chosen - 1] : undefined;
  if (choice) {
    return `**用户选了：${adviceChoiceText(choice)}**\n`
      + (choice.stop ? now ? "也就是到此为止：除了他另外补的那句，不要再改代码；把现状跟用户说清楚，然后正常收尾。"
        : "那时定的是到此为止，这件事不要自己接着追；这一轮只做现在交代你的。"
        : "这是用户的决定，照它做；跟审查报告冲突的地方以它为准。") + carvedNote(row);
  }
  const question = row.question;
  if (!question) return "按用户的话做；跟审查报告冲突的地方以他的话为准。";
  return `用户没有从选项里选，写的是：${row.userReply ?? "（没有留下原话）"}\n`
    + `能看出他要怎么做就照做，跟审查报告冲突的地方以他的话为准；没有回答到这件事，就用 ask_question 按下面的选项重新问他：\n`
    + `${question.summary}${listed(question.choices.map(adviceChoiceText))}\n推荐第 ${question.recommended} 个：${question.recommendReason}`
    + question.choices.map((item, index) => item.dispatch ? `\n他要的是第 ${index + 1} 个的话，用 suggest_dispatch 把这条任务挂出来（base="${item.dispatch.base}"）：「${item.dispatch.title}」\n${item.dispatch.body}` : "").join("");
}

/** 他选的那一项要另开的任务，选下那一刻就挂出来了（carve.ts）。 */
function carvedNote(row: AdviceRow): string {
  const carved = row.chosen !== null ? row.question?.choices[row.chosen - 1]?.dispatch : undefined;
  return carved ? `\n要另开的「${carved.title}」已经挂在用户的回复框顶上（或者他已经派出去了），由他派：他没有另外交代就不要在这里做，也不要再挂或再建一遍。` : "";
}

/** 交给执行者的正文里标着是哪一次顾问记录：送到了，就按它记「交到手上了」（answer.ts `adviceForTurn`）。 */
export const adviceMark = (row: Pick<AdviceRow, "id">): string => `顾问记录 ${row.id}`;

/**
 * 用户答完那道选择题之后，附给执行者的来龙去脉（它的会话里没有顾问说过的话）。`said` = 这一轮的正文就是定它的那一句；
 * 不是的话（别的话先起了一轮，或者上次附过、那一轮没正常结束），就说清是先前定的，连原话一起给。
 */
export function userDecisionNote(row: AdviceRow, previous: AdviceRow | null, said: boolean): string {
  const source = row.submission ? row : previous;
  const report = row.runId && row.round !== null ? freeReviewReportPath(row.taskId, row.runId, row.round) : null;
  return `\n\n(Navi：${said ? "上面这句是用户被问到下面这件事之后说的" : `用户先前被问到下面这件事，已经定了，原话是：${row.userReply ?? "（没有留下）"}`}。\n${source ? `${adviceBody(source)}\n` : ""}`
    + (report ? `对应的审查报告：${report}\n` : "") + `${userPicked(row, said)}\n`
    + `改了代码的话，验证后调 complete_task(taskId="${row.taskId}")。)`;
}

/** 用户推翻了顾问定的那个结论。 */
export function overturnPrompt(row: AdviceRow, note: string): string {
  return `我不同意顾问之前替我定的那个判断（${row.submission?.summary ?? "见上文"}）。按我说的来：\n\n${note}`;
}

/**
 * 用户定过的那几道题，写进审查者的需求材料。不带的话，新开的审查链不知道哪个问题是用户知情留下的，会原样再报一遍，
 * 用户就得把同一件事再定一次。留到哪为止照他的话：只有一个字都没补的到此为止才写成「留着不改」。
 */
export function userDecisionsSection(rows: readonly AdviceRow[]): string {
  if (!rows.length) return "";
  const items = rows.map((row, index) => {
    const question = row.question!;
    const choice = row.chosen !== null ? question.choices[row.chosen - 1] : undefined;
    const report = row.runId && row.round !== null ? freeReviewReportPath(row.taskId, row.runId, row.round) : null;
    return `${index + 1}. [${row.decidedAt}] 问用户的是：${question.summary}`
      + (question.context?.length ? listed(question.context).replaceAll("\n", "\n   ") : "")
      + (report ? `\n   说的是这份审查报告里的问题：${report}` : "")
      + `\n   用户的答复：${row.userReply?.trim() || (choice ? adviceChoiceText(choice) : "（没有留下原话）")}`
      + ((row.userReply?.length ?? 0) >= REPLY_KEPT ? `\n   （原话太长，这里只有前 ${REPLY_KEPT} 字；全文在 ${join(RUNS_DIR, row.taskId)} 下的会话正文里，找同一句开头）` : "")
      + (stopsAlone(question, row.chosen, row.userReply) ? "\n   【到此为止】报告里的这个问题用户知道、决定留着不改。"
        : choice?.stop ? "\n   他选了到此为止，但另外补了话：补的那些照样要做到，没做到的拦验收；其余的才是留着不改。" : "");
  });
  return `## 用户已经定过的取舍\n\n`
    + `做的过程中有几件事停下来问过用户，用户定了下面这些（按时间先后）。与原始需求**同等效力**，冲突时以更晚的为准。\n`
    + `用户决定留着不改的问题不算拦验收：换个触发方式、换个入口还是同一个问题。要提就放进「不拦验收」，写明用户已经定过。`
    + `他后来又要求改的（上面的追加需求、下面更晚的答复），就不再是留着的。用户没提到的问题照常审。\n\n${items.join("\n")}\n\n`;
}
