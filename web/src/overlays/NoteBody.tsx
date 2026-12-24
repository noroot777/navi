import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ClipboardEventHandler, type KeyboardEvent, type MouseEvent } from "react";
import { MarkdownBody } from "../components/MarkdownBody.tsx";
import { readSourceMap } from "../components/markdownSourceMap.ts";
import { textareaLayout } from "../lib/textareaLayout.ts";

/** 停在原文第几个字，那一行在屏幕上多高（行的正中；看不见时是 null）。 */
type Spot = { offset: number; y: number | null };

/**
 * 随手记正文：看到的是渲染好的，点哪儿光标就在哪儿，一打字就地换成原文接着写，焦点离开再画回去。
 *
 * **鼠标从不换界面，动了键盘才换。** 单击、双击、三击、按住拖着扩选是一串连着的手势，中途把底下的字换成
 * 排版不同的原文，后面几下就都落在别的字上。所以点一下只放光标：焦点进了垫在后面、看不见的 textarea，
 * 光标画在渲染好的字上；选词、选段、复制整个交给浏览器。
 *
 * textarea 一直是同一个：输入法从第一个字母起就在它里面，换成原文只是让它露出来。
 *
 * 露出来和收回去时，光标那一行在屏幕上不动。换一条随手记时由调用方换 key 重挂。
 */
export function NoteBody({ body: stored, startEditing, onChange, onPaste }: {
  body: string;
  /** 挂上就在写（空白新记录）。 */
  startEditing: boolean;
  onChange: (body: string) => void;
  onPaste: ClipboardEventHandler<HTMLTextAreaElement>;
}) {
  // 接口存进来的正文可能带 Windows 换行，textarea 一律当成 \n：两边的位置得按同一份数。
  const body = stored.replace(/\r\n?/g, "\n");
  const [editing, setEditing] = useState(startEditing);
  // 没有字就没有可渲染的，直接是输入框。
  const showsSource = editing || !body;
  const previewRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const caretRef = useRef<HTMLSpanElement>(null);
  /** 光标停在渲染好的字上时，它在原文的位置；焦点不在这儿时是 null。 */
  const restingRef = useRef<number | null>(null);
  const spotRef = useRef<Spot | null>(null);
  const [caret, setCaret] = useState<{ left: number; top: number; height: number } | null>(null);

  const sourceMap = useCallback(() => {
    const rendered = previewRef.current?.querySelector(".task-markdown");
    return rendered ? readSourceMap(rendered, body) : null;
  }, [body]);

  /** 把光标画在渲染好的字上。 */
  const drawCaret = useCallback((nearY?: number) => {
    const preview = previewRef.current;
    const offset = restingRef.current;
    if (!preview || offset === null) return;
    const at = sourceMap()?.caretAt(offset, nearY);
    const area = preview.getBoundingClientRect();
    setCaret(at ? { left: at.left - area.left + preview.scrollLeft, top: at.top - area.top + preview.scrollTop, height: at.height } : null);
  }, [sourceMap]);

  // 面板变宽变窄会重新折行。
  useEffect(() => {
    const preview = previewRef.current;
    if (!preview) return;
    const observer = new ResizeObserver(() => drawCaret());
    observer.observe(preview);
    return () => observer.disconnect();
  }, [drawCaret, showsSource]);

  useLayoutEffect(() => {
    if (!startEditing) return;
    const textarea = textareaRef.current!;
    textarea.focus({ preventScroll: true });
    textarea.setSelectionRange(textarea.value.length, textarea.value.length);
    textarea.scrollTop = textarea.scrollHeight;
  }, []);

  useLayoutEffect(() => {
    const spot = spotRef.current;
    if (!spot) return;
    spotRef.current = null;
    const preview = previewRef.current;
    if (preview) {
      const at = sourceMap()?.caretAt(spot.offset);
      if (at && spot.y !== null) preview.scrollTop += at.top + at.height / 2 - spot.y;
      return;
    }
    const textarea = textareaRef.current!;
    const { top, height } = textarea.getBoundingClientRect();
    textarea.scrollTop = textareaLayout(textarea, spot.offset).center - (spot.y ?? top + height / 2) + top;
    // 露出来的那一下就把光标挪远了（⌘↓、翻页）：跟着光标走。
    const { selectionStart, selectionEnd, clientHeight } = textarea;
    const { center } = textareaLayout(textarea, selectionStart);
    if (selectionStart === selectionEnd && (center < textarea.scrollTop || center > textarea.scrollTop + clientHeight)) {
      textarea.scrollTop = center - clientHeight / 2;
    }
  }, [showsSource]);

  const reveal = () => {
    if (editing) return;
    const preview = previewRef.current;
    if (preview && restingRef.current !== null) {
      const area = preview.getBoundingClientRect();
      const line = caretRef.current?.getBoundingClientRect();
      const y = line ? line.top + line.height / 2 : null;
      spotRef.current = { offset: restingRef.current, y: y !== null && y > area.top && y < area.bottom ? y : null };
    }
    setCaret(null);
    setEditing(true);
  };

  const onClick = (event: MouseEvent<HTMLDivElement>) => {
    if ((event.target as Element).closest("a, button, [role='button'], [role='link']")) return;
    // 选着字：是要复制，焦点别动。
    if (!window.getSelection()?.isCollapsed) return;
    const textarea = textareaRef.current!;
    const offset = sourceMap()?.offsetAt(event.clientX, event.clientY) ?? body.length;
    restingRef.current = offset;
    textarea.setSelectionRange(offset, offset);
    textarea.focus({ preventScroll: true });
    drawCaret(event.clientY);
  };

  // 选过字、焦点停在正文上时全选：只选正文，不带上旁边的列表。
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== "a") return;
    event.preventDefault();
    window.getSelection()?.selectAllChildren(event.currentTarget);
  };

  /** 键盘 Tab 进来的：光标停在上次的位置，看不见就滚过去。 */
  const onFocus = (textarea: HTMLTextAreaElement) => {
    // 点进来的已经放好了；切去别的窗口再回来的，也还停在原处。
    if (showsSource || restingRef.current !== null) return;
    const offset = textarea.selectionStart;
    restingRef.current = offset;
    textarea.setSelectionRange(offset, offset);
    const preview = previewRef.current!;
    const area = preview.getBoundingClientRect();
    const at = sourceMap()?.caretAt(offset);
    if (at && (at.top < area.top || at.top + at.height > area.bottom)) preview.scrollTop += at.top - (area.top + area.height / 2);
    drawCaret();
  };

  const onBlur = (textarea: HTMLTextAreaElement) => {
    // 切去别的窗口再回来，焦点还在这儿：接着写，不收起来。
    if (document.activeElement === textarea) return;
    restingRef.current = null;
    setCaret(null);
    if (!editing) return;
    const offset = textarea.selectionStart;
    const { center, top } = textareaLayout(textarea, offset);
    const { scrollTop, clientHeight } = textarea;
    const seen = center > scrollTop && center < scrollTop + clientHeight ? { offset, center } : top;
    if (body) spotRef.current = { offset: seen.offset, y: textarea.getBoundingClientRect().top + seen.center - scrollTop };
    setEditing(false);
  };

  return (
    <div className="note-body">
      {!showsSource && (
        <div ref={previewRef} className="note-editor-preview" tabIndex={-1} onClick={onClick} onKeyDown={onKeyDown}>
          <MarkdownBody text={body} sourceMap />
          {caret && <span ref={caretRef} className="note-caret" style={caret} aria-hidden="true" />}
        </div>
      )}
      <textarea
        ref={textareaRef}
        className={showsSource ? undefined : "is-behind"}
        aria-label="随手记正文"
        value={body}
        placeholder="记下临时想法、路径、验证清单…"
        onChange={(event) => { reveal(); onChange(event.target.value); }}
        onSelect={({ currentTarget: { selectionStart, selectionEnd } }) => {
          const resting = restingRef.current;
          if (resting !== null && (selectionStart !== resting || selectionEnd !== resting)) reveal();
        }}
        onPaste={onPaste}
        onFocus={(event) => onFocus(event.currentTarget)}
        onBlur={(event) => onBlur(event.currentTarget)}
      />
    </div>
  );
}
