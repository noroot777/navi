// 一条 agent 气泡:若干分段 → **一份文档 + 几个步骤位置**。
//
// 分段(conversationSegments)回答的是「工具调用插在正文的第几个字之后」,它从来不是
// 「几份正文」。可上一版真把它当成几份正文渲染了 —— 每段各自过一遍渲染器,于是整篇文档
// 级的定义(链接引用定义、脚注定义)只要跨过一个工具步骤就两头落空:前一段没有定义、后一
// 段没有引用它的正文,那张截图谁都画不出来,而附件卡片已经被认领走(审查第 3 轮 R2 实测:
// 页面 0 图 0 卡片,同一份正文完整渲染则有 1 张红图)。
//
// 所以这里把分段**折算**成一份文档:
//   · 正文拼回去,配图也在整条消息上配一次(turnImageDocument);
//   · 每一段的执行事件 + 附件卡片变成一个「步骤」,带着它在正文里的偏移;
//   · 折叠(执行过程)怎么切在 shared 的 turnLayout,服务端给手机算说法用的是同一份;它只是「前几个步骤 + 前面那截正文收起来」,仍在同一棵语法树里完成。
// 渲染侧照着偏移把步骤插进顶层块之间(见 components/markdownLayout)。
import { turnLayout, type TurnLayout, type TurnStop } from "@navi/shared/conversation/turnLayout";
import type { AgentContentSegment } from "./conversationModel.ts";
import { turnImageDocument } from "./turnImages.ts";

export type { TurnStop } from "@navi/shared/conversation/turnLayout";

export type TurnDocument = TurnLayout & {
  /** 整条消息的正文(图已经配好)。步骤与折叠的偏移都落在这一份上。 */
  text: string;
};

export function turnDocument(
  segments: AgentContentSegment[],
  { live, taskId }: { live: boolean; taskId?: string },
): TurnDocument {
  const { markdown, claimed, remap } = turnImageDocument(
    segments.map((segment) => segment.markdown).join(""),
    segments.flatMap((segment) => segment.attachmentSources ?? []),
    taskId,
  );
  const { stops, fold } = turnLayout(segments, {
    live,
    // 正文认领走的那几份拷贝不再铺卡片 —— 它们已经画在正文里了。
    cards: (paths) => (claimed.size ? paths.filter((path) => !claimed.has(path)) : paths),
  });
  // 排版在原文上算,改写之后挪到新坐标上。
  const moved = (stop: TurnStop): TurnStop => ({ ...stop, offset: remap(stop.offset) });
  return {
    text: markdown,
    stops: stops.map(moved),
    fold: fold && { ...fold, offset: remap(fold.offset) },
  };
}
