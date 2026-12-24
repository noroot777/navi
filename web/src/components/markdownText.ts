/**
 * mdast 里的一段文字。`offsets` 是每个字在原文里的位置（末尾多一项：最后一个字之后），见 markdownSourceMap；
 * `range` 是插件自己认出来的节点（没有 position）连记号占的那一截。
 */
export type MarkdownNode = {
  type: string;
  value?: string;
  url?: string;
  children?: MarkdownNode[];
  data?: { hName?: string; hProperties?: Record<string, unknown>; offsets?: number[]; range?: [number, number] };
  position?: { start: { offset?: number }; end: { offset?: number } };
};

/** 拆一段文字：字和它的原文位置一起切。凡是拆文字的插件都走这里，拆完每一段仍认得自己从哪儿来。 */
export function sliceText(node: MarkdownNode, from: number, to: number): MarkdownNode {
  const offsets = node.data?.offsets?.slice(from, to + 1);
  return { type: "text", value: node.value!.slice(from, to), ...(offsets && { data: { offsets } }) };
}
