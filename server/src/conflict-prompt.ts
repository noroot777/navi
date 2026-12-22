// 叫任务解冲突的那句话。三种来路（验收撞上、用户点了「让它解」、下游要开工而几条前置合不到一起）只有「为什么
// 叫你」和「合谁」不同，怎么解、什么不许动、拿不准怎么办是同一份。
//
// 句首那个【…需要你解冲突】和「冲突文件：」「请你来解决：」几行是会话里那张卡认的（web systemNoticeModel.ts）。
import { partyLabel, type ConflictParty } from "./conflict-ledger.js";

/**
 * 推送档（task-accept-push.ts）撞上的是**远程**新推的提交、本地目标分支又没能同步时：让任务直接合远程那一头
 * （这个提交已经拉进仓库，任务的工作区读得到），合本地那份旧的目标分支解不到这次的冲突。
 */
export type RemoteConflictTip = { label: string; commit: string };

const fileList = (files: string[]) => `冲突文件：\n${files.map((file) => `- ${file}`).join("\n")}\n\n`;

const CHECK = `解完自查一遍（构建 / 类型检查 / 必要的真实验证），确认既没破坏你这次的改动，也没覆盖别人的改动；\n`;

const ASK = `如果冲突需要产品决策（两边改动语义打架、你判断不了该留谁），用 \`ask_question\` 问用户——` +
  `但**提问前先 \`git merge --abort\` 把工作区收干净**，拿到答复后重新 merge 再解。` +
  `半合并状态（冲突标记还在、索引是 UU）留在那里会绊倒后续的任何一步：下一轮 agent 在冲突态里开工、` +
  `验收清理时 \`git worktree remove\` 因工作区脏而失败。`;

/** 和要合入的分支冲突。`preview` = 验收前预演撞上的；`asked` = 还没验收，用户看到冲突标记点了「让它解」。 */
export function targetConflictPrompt(p: {
  sourceBranch: string; targetBranch: string; conflictFiles: string[];
  preview?: boolean; asked?: boolean; remote?: RemoteConflictTip;
}): string {
  const why = p.asked
    ? `【还没验收 · 需要你解冲突】\n` +
      `目标分支 \`${p.targetBranch}\` 动过之后，你的任务分支 \`${p.sourceBranch}\` 合不进去了，用户让你来解。` +
      `还没有真的合并，两个分支都一个字没动。\n\n`
    : `【验收未通过 · 需要你解冲突】\n` + (p.remote
      ? `用户点了「验收通过」并选了推送到 ${p.remote.label}。远程有别人新推的提交（${p.remote.commit.slice(0, 12)}），跟你的任务分支 ` +
        `\`${p.sourceBranch}\` 冲突；本地 \`${p.targetBranch}\` 没能同步到它（项目目录里有东西挡着），所以这次要你直接合远程那个提交。` +
        `目标分支和远程都一个字没动。\n\n`
      : p.preview
      // 合并预览档（shared/src/accept-gate.ts 的 AcceptGateBaseline）：冲突是在**预演**里撞上的，
      // 真合并压根没开始。说成「已回滚」会让它去找一次并不存在的合并。
      ? `用户点了「验收通过」。这个项目的门禁基准是「合并预览」：跑验收前置命令之前，先预演把目标分支 \`${p.targetBranch}\` ` +
        `合进你的任务分支 \`${p.sourceBranch}\`，预演发生冲突，所以门禁没有跑，两个分支都一个字没动。\n\n`
      : `用户点了「验收通过」，后端把你的任务分支 \`${p.sourceBranch}\` 合并到目标分支 \`${p.targetBranch}\` 时发生冲突，` +
        `已经安全回滚（merge --abort），目标分支一个字没动。\n\n`);
  return why + fileList(p.conflictFiles) +
    `请你来解决：\n` +
    (p.remote
      ? `1. 在你自己的工作目录里 \`git merge ${p.remote.commit}\`（把远程那一头合进任务分支），逐个解掉冲突并提交；\n`
      : `1. 在你自己的工作目录里 \`git merge ${p.targetBranch}\`（把目标分支合进任务分支），逐个解掉冲突并提交；\n`) +
    `2. ${CHECK}` +
    `3. **不要动目标分支**：不要 checkout 或合并到目标分支，不要删 worktree / 分支——这些一律由验收动作统一做；\n` +
    `4. 完成后告诉用户可以${p.asked ? "" : "重新"}点验收（那时会是 fast-forward）。\n\n` + ASK;
}

/** 下游要开工，几条前置（或前置和目标分支）合不到一起，叫其中一条来解。`others` 照合的先后排。 */
export function prerequisiteConflictPrompt(p: {
  downstream: string; others: ConflictParty[]; files: string[]; review: boolean;
}): string {
  const names = p.others.map(partyLabel).join("、");
  const merges = p.others.map((party) => party.kind === "target"
    ? `\`git merge ${party.branch}\`（目标分支 ${party.branch}）`
    : `\`git merge ${party.commit}\`（${party.name}交出来的那一版）`);
  return `【下游等着开工 · 需要你解冲突】\n` +
    `「${p.downstream}」建在你的代码上面，开工要把你和${names}的代码合在一起，但合不到一起，所以叫你来解。` +
    `谁的分支都没动过。\n\n` + fileList(p.files) +
    `请你来解决：\n` +
    (merges.length === 1
      ? `1. 在你自己的工作目录里 ${merges[0]}，合进你的任务分支，逐个解掉冲突并提交；\n`
      : `1. 在你自己的工作目录里按顺序一个一个合进你的任务分支，逐个解掉冲突并提交：\n${merges.map((merge) => `   - ${merge}\n`).join("")}`) +
    `2. ${CHECK}` +
    `3. **只动你自己的分支**：不要 checkout 或合并到目标分支，不要碰别的任务的分支和工作区，不要删 worktree / 分支；\n` +
    `4. 提交干净就算解完，不用叫用户点什么：${p.review ? "会自动重新审查，审过之后" : ""}「${p.downstream}」会自己开工。\n\n` + ASK;
}
