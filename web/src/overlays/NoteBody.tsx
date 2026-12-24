import { useLayoutEffect, useRef, type ClipboardEventHandler, type KeyboardEvent, type MouseEvent } from "react";
import { MarkdownBody } from "../components/MarkdownBody.tsx";
import { readSourceMap } from "../components/markdownSourceMap.ts";
import { textareaLayout } from "../lib/textareaLayout.ts";

/** 停在原文第几个字，那一行在屏幕上多高（行的正中）。 */
type Spot = { offset: number; y: number | null };

/** 正文里此刻选着字没有。 */
const hasSelectionIn = (element: Element) => {
  const selection = window.getSelection();
  return !!selection && !selection.isCollapsed && selection.containsNode(element, true);
};

/**
 * 随手记正文：平时是渲染好的，点一下从点的那个字接着改，焦点离开再画回去。
 *
 * 读和改是两块不同的元素，换一次就是新挂上的一块 —— 光标在头上、滚动也在头上。所以两头换的时候都把
 * 「停在原文哪个字、那一行在屏幕上多高」带过去（spot），眼睛看着的那一行不动。
 *
 * 换一条随手记时由调用方换 key 重挂，这里不必分辨手上的位置是哪一条的。
 */
export function NoteBody({ body: stored, editing, onEditing, onChange, onPaste }: {
  body: string;
  editing: boolean;
  onEditing: (editing: boolean) => void;
  onChange: (body: string) => void;
  onPaste: ClipboardEventHandler<HTMLTextAreaElement>;
}) {
  // 接口存进来的正文可能带 Windows 换行，textarea 一律当成 \n：两边的位置得按同一份数。
  const body = stored.replace(/\r\n?/g, "\n");
  const previewRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const spotRef = useRef<Spot | null>(null);
  const clearingRef = useRef(false);
  /** 进编辑的那一下压着的词。连着点第二下、第三下时按它选，见 onMultiClick。 */
  const clickedRef = useRef<{ offset: number; word: [number, number] | null } | null>(null);

  const sourceMap = () => {
    const rendered = previewRef.current?.querySelector(".task-markdown");
    return rendered ? readSourceMap(rendered, body) : null;
  };

  useLayoutEffect(() => {
    const spot = spotRef.current;
    const textarea = textareaRef.current;
    if (textarea) {
      const offset = Math.min(spot?.offset ?? textarea.value.length, textarea.value.length);
      textarea.focus({ preventScroll: true });
      textarea.setSelectionRange(offset, offset);
      const { top, height } = textarea.getBoundingClientRect();
      textarea.scrollTop = textareaLayout(textarea, offset).center - ((spot?.y ?? top + height / 2) - top);
      return;
    }
    const y = spot && sourceMap()?.centerOf(spot.offset);
    if (previewRef.current && spot?.y != null && y != null) previewRef.current.scrollTop += y - spot.y;
    // 只在读和改互换的那一下对位；正文变了不重来。
  }, [editing]);

  const startAt = (spot: Spot) => {
    spotRef.current = spot;
    onEditing(true);
  };

  const onClick = (event: MouseEvent<HTMLDivElement>) => {
    if ((event.target as Element).closest("a, button, [role='button'], [role='link']")) return;
    // 拖着选了一段是要复制；选着字时点一下是取消选择。都不是要改。
    if (clearingRef.current || hasSelectionIn(event.currentTarget)) return;
    const map = sourceMap();
    const offset = map?.offsetAt(event.clientX, event.clientY) ?? 0;
    clickedRef.current = { offset, word: map?.wordAt(event.clientX, event.clientY) ?? null };
    startAt({ offset, y: map?.centerOf(offset) ?? null });
  };

  // 双击选词、三击选行：第一下已经把字换成了原文，排版不同，指针底下早不是刚才那个词了。所以后面几下
  // 不看指针现在压着什么，按第一下点的那个字来选。
  const onMultiClick = (event: MouseEvent<HTMLTextAreaElement>) => {
    const clicked = clickedRef.current;
    if (event.detail < 2 || !clicked) {
      clickedRef.current = null;
      return;
    }
    event.preventDefault();
    const textarea = event.currentTarget;
    if (event.detail === 2) {
      if (clicked.word) textarea.setSelectionRange(...clicked.word);
      return;
    }
    const lineEnd = textarea.value.indexOf("\n", clicked.offset);
    textarea.setSelectionRange(
      textarea.value.lastIndexOf("\n", clicked.offset - 1) + 1,
      lineEnd < 0 ? textarea.value.length : lineEnd,
    );
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.target !== event.currentTarget) return;
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "a") {
      event.preventDefault();
      window.getSelection()?.selectAllChildren(event.currentTarget);
      return;
    }
    if (event.metaKey || event.ctrlKey || (event.key !== "Enter" && event.key !== " ")) return;
    event.preventDefault();
    const offset = spotRef.current?.offset ?? body.length;
    const { top, bottom } = event.currentTarget.getBoundingClientRect();
    const y = sourceMap()?.centerOf(offset) ?? null;
    startAt({ offset, y: y !== null && y > top && y < bottom ? y : null });
  };

  const onBlur = (textarea: HTMLTextAreaElement) => {
    // 切去别的窗口再回来，焦点还在这儿：接着写，不收起来。
    if (document.activeElement === textarea) return;
    const offset = textarea.selectionStart;
    const { center, top } = textareaLayout(textarea, offset);
    const { scrollTop, clientHeight } = textarea;
    const seen = center > scrollTop && center < scrollTop + clientHeight ? { offset, center } : top;
    spotRef.current = { offset: seen.offset, y: textarea.getBoundingClientRect().top + seen.center - scrollTop };
    onEditing(false);
  };

  if (editing) {
    return <textarea ref={textareaRef} value={body} onChange={(event) => onChange(event.target.value)} onPaste={onPaste} onMouseDown={onMultiClick} onBlur={(event) => onBlur(event.currentTarget)} placeholder="记下临时想法、路径、验证清单…" />;
  }
  return (
    <div
      ref={previewRef}
      className="note-editor-preview"
      role="textbox"
      tabIndex={0}
      aria-label="随手记正文，点击编辑"
      onMouseDown={(event) => { clearingRef.current = hasSelectionIn(event.currentTarget); }}
      onClick={onClick}
      onKeyDown={onKeyDown}
    >
      {body ? <MarkdownBody text={body} sourceMap /> : <p className="note-editor-placeholder">点击继续编辑随手记</p>}
    </div>
  );
}
