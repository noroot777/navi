import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ClipboardEvent, type ClipboardEventHandler, type KeyboardEvent, type MouseEvent } from "react";
import { MarkdownBody } from "../components/MarkdownBody.tsx";
import { replaceSelection, type SourceEdit } from "../components/markdownEdit.ts";
import { readSourceMap, type CaretBox, type SourceMap, type SourceSelection } from "../components/markdownSourceMap.ts";
import { writeRichCopy } from "../lib/richCopy.ts";
import { textareaLayout } from "../lib/textareaLayout.ts";

/** 停在原文第几个字，那一行在屏幕上多高（行的正中；看不见时是 null）。 */
type Spot = { offset: number; y: number | null };

/** 屏幕上选中的那一段；`backward` 是从后往前拖出来的，`source` 是它在原文里的各段（全选时不用分）。 */
type Picked = { range: Range; text: string; backward: boolean; source: SourceSelection | null };

/** 停在渲染好的字上的光标或选区：在原文的起止；选着字时再加上屏幕上的那一段。 */
type Resting = { start: number; end: number; picked: Picked | null };

/** 选区由 textarea 拿着时，屏幕上选中的那段字靠它显示（styles/note-body.css）。 */
const PICKED = "note-picked";
const canPaint = () => typeof Highlight !== "undefined" && !!CSS.highlights;

/** 交给浏览器选着，哪头是起点照旧：接着按 Shift 扩选，动的是另一头。 */
const select = (selection: Selection, range: Range, backward: boolean) => {
  const from = [range.startContainer, range.startOffset] as const;
  const to = [range.endContainer, range.endOffset] as const;
  if (backward) selection.setBaseAndExtent(...to, ...from);
  else selection.setBaseAndExtent(...from, ...to);
};

/**
 * 随手记正文：看到的是渲染好的，点哪儿光标就在哪儿，一打字就地换成原文接着写，焦点离开再画回去。
 *
 * **鼠标从不换界面，动了键盘才换。** 单击、双击、三击、按住拖着扩选是一串连着的手势，中途把底下的字换成
 * 排版不同的原文，后面几下就都落在别的字上。选到哪儿整个由浏览器说了算。
 *
 * **手势一停，光标或选区就交给垫在后面、看不见的 textarea。** 屏幕上看到的光标、选中的字，就是接下来打字、
 * 删除、粘贴、组字要动的那一处；渲染好的字上只是把它画出来。
 * 选中的一段在原文里不一定连着，改的时候按语法树算（markdownEdit.ts），不是把起止之间的都换掉。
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
  /** 焦点不在这儿时是 null。 */
  const restingRef = useRef<Resting | null>(null);
  const spotRef = useRef<Spot | null>(null);
  const [caret, setCaret] = useState<CaretBox | null>(null);

  const mapRef = useRef<{ rendered: Element; body: string; map: SourceMap } | null>(null);
  const sourceMap = useCallback(() => {
    const rendered = previewRef.current?.querySelector(".task-markdown");
    if (!rendered) return null;
    const cached = mapRef.current;
    if (cached?.rendered === rendered && cached.body === body && cached.map.isLive()) return cached.map;
    const map = readSourceMap(rendered, body);
    mapRef.current = { rendered, body, map };
    return map;
  }, [body]);
  // 挪一下光标不重新解析整篇。
  const rendered = useMemo(() => <MarkdownBody text={body} sourceMap />, [body]);

  /** 把光标画在渲染好的字上。 */
  const drawCaret = useCallback((known?: CaretBox | null) => {
    const preview = previewRef.current;
    const resting = restingRef.current;
    if (!preview || !resting || resting.picked) return;
    const at = known ?? sourceMap()?.caretAt(resting.start);
    const area = preview.getBoundingClientRect();
    setCaret(at ? { left: at.left - area.left + preview.scrollLeft, top: at.top - area.top + preview.scrollTop, height: at.height } : null);
  }, [sourceMap]);

  const clearDrawn = () => {
    setCaret(null);
    if (canPaint()) CSS.highlights.delete(PICKED);
  };
  useEffect(() => () => { if (canPaint()) CSS.highlights.delete(PICKED); }, []);

  /** 光标或选区交给 textarea，屏幕上照样画着。 */
  const rest = (start: number, end: number, picked: Picked | null, known?: CaretBox | null) => {
    const textarea = textareaRef.current!;
    restingRef.current = { start, end, picked };
    textarea.focus({ preventScroll: true });
    textarea.setSelectionRange(start, end, picked?.backward ? "backward" : "forward");
    clearDrawn();
    if (picked && canPaint()) CSS.highlights.set(PICKED, new Highlight(picked.range));
    drawCaret(known);
  };

  /** 浏览器选好的那一段交给 textarea。拖到正文外面去的只算正文里的那一截。 */
  const restOnSelection = () => {
    const selection = window.getSelection();
    const content = previewRef.current?.querySelector(".task-markdown");
    if (!selection || selection.isCollapsed || !content) return;
    const range = selection.getRangeAt(0).cloneRange();
    const whole = document.createRange();
    whole.selectNodeContents(content);
    if (range.compareBoundaryPoints(Range.START_TO_START, whole) < 0) range.setStart(whole.startContainer, whole.startOffset);
    if (range.compareBoundaryPoints(Range.END_TO_END, whole) > 0) range.setEnd(whole.endContainer, whole.endOffset);
    const source = sourceMap()?.selectionOf(range);
    if (!source) return;
    const anchor = document.createRange();
    anchor.setStart(selection.anchorNode!, selection.anchorOffset);
    const backward = anchor.compareBoundaryPoints(Range.START_TO_START, selection.getRangeAt(0)) > 0;
    select(selection, range, backward);
    const start = Math.min(...source.spans.map(([from]) => from));
    const end = Math.max(...source.spans.map(([, to]) => to));
    rest(start, end, { range, text: selection.toString(), backward, source });
  };

  /** 全选只选正文，不带上旁边的列表；原文里一个记号都不剩下。 */
  const restOnAll = () => {
    const selection = window.getSelection();
    const content = previewRef.current?.querySelector(".task-markdown");
    if (!selection || !content) return;
    selection.selectAllChildren(content);
    rest(0, body.length, { range: selection.getRangeAt(0).cloneRange(), text: selection.toString(), backward: false, source: null });
  };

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
    const resting = restingRef.current;
    if (preview && resting) {
      const area = preview.getBoundingClientRect();
      const line = caretRef.current?.getBoundingClientRect() ?? sourceMap()?.caretAt(resting.start);
      const y = line ? line.top + line.height / 2 : null;
      spotRef.current = { offset: resting.start, y: y !== null && y > area.top && y < area.bottom ? y : null };
    }
    clearDrawn();
    setEditing(true);
  };

  /** 当成在输入框里亲手改的：能撤销，也照样报 onChange。 */
  const apply = ({ from, to, insert, caret }: SourceEdit) => {
    const textarea = textareaRef.current!;
    textarea.setSelectionRange(from, to);
    if (insert) document.execCommand("insertText", false, insert);
    else document.execCommand("delete");
    textarea.setSelectionRange(caret, caret);
  };

  /** 选着渲染好的字时，打字、删除、粘贴、剪切都从这儿改；不归它管的（没选着、全选）返回 false。 */
  const replacePicked = (text: string) => {
    const resting = restingRef.current;
    const source = resting?.picked?.source;
    if (showsSource || !source) return false;
    // 下面改原文也会触发 beforeinput：先放下，免得又绕回来。
    restingRef.current = { ...resting, picked: null };
    const edit = replaceSelection(body, source, text);
    // 改了就会碰坏没选中的：一个字不动，亮出原文和选区，由人自己来。
    if (edit) apply(edit);
    else reveal();
    return true;
  };
  const replacePickedRef = useRef(replacePicked);
  replacePickedRef.current = replacePicked;

  useEffect(() => {
    const textarea = textareaRef.current!;
    // React 的 onBeforeInput 不带 inputType，也不报删除。
    const onBeforeInput = (event: InputEvent) => {
      // 组字拦不住，等它组完再算（onCompositionEnd）。
      if (event.isComposing || !event.cancelable || !/^(insert|delete)/.test(event.inputType)) return;
      const text = /^insert(LineBreak|Paragraph)$/.test(event.inputType)
        ? "\n"
        : event.data ?? event.dataTransfer?.getData("text/plain") ?? "";
      if (replacePickedRef.current(text.replace(/\r\n?/g, "\n"))) event.preventDefault();
    };
    textarea.addEventListener("beforeinput", onBeforeInput);
    return () => textarea.removeEventListener("beforeinput", onBeforeInput);
  }, []);

  /**
   * 选着字组字：输入法自己把起止之间整段换掉，拦不住。组字期间的样子只在输入框里，不往外报；组完撤掉它那一下，
   * 再按选中的那几段一次改好 —— 撤销、重做、保存见到的都只有改之前和改好的。
   */
  const composingRef = useRef<{ before: string; start: number; end: number; source: SourceSelection } | null>(null);
  const [composing, setComposing] = useState<string | null>(null);
  const onCompositionStart = () => {
    const resting = restingRef.current;
    const source = resting?.picked?.source;
    composingRef.current = !showsSource && source ? { before: body, start: resting.start, end: resting.end, source } : null;
  };
  const onCompositionEnd = (textarea: HTMLTextAreaElement) => {
    if (!composingRef.current) return;
    const { before, start, end, source } = composingRef.current;
    const text = textarea.value.slice(start, textarea.value.length - (before.length - end));
    const edit = text ? replaceSelection(before, source, text) : null;
    document.execCommand("undo");
    composingRef.current = null;
    setComposing(null);
    // 浏览器没撤回去的，整篇写回来。
    if (textarea.value !== before) apply({ from: 0, to: textarea.value.length, insert: before, caret: start });
    if (edit) apply(edit);
    else textarea.setSelectionRange(start, end);
  };

  const onMouseDown = (event: MouseEvent<HTMLDivElement>) => {
    const selection = window.getSelection();
    const resting = restingRef.current;
    const from = resting && (resting.picked?.range ?? sourceMap()?.rangeAt(resting.start));
    // 按住 Shift 扩选、右键复制接着刚才那一段（或光标），先还给浏览器；别的都是重新选，旧的先清掉 —— 留着的话，
    // 点在选中的字上要等 click 之后才取消，那一刻看着还像选着。
    const continues = event.shiftKey || event.ctrlKey || event.button !== 0;
    if (!continues) selection?.removeAllRanges();
    else if (selection && from) select(selection, from, !!resting.picked?.backward);
    // 拖到正文外面才松手的，正文收不到 click。
    if (event.button !== 0) return;
    window.addEventListener("mouseup", ({ target }) => {
      if (!previewRef.current?.contains(target as Node) && canPaint()) restOnSelection();
    }, { once: true });
  };

  const onClick = (event: MouseEvent<HTMLDivElement>) => {
    if (!window.getSelection()?.isCollapsed) {
      // 画不出选中的字就先留给浏览器，等动了键盘再交（onKeyDown）。
      if (canPaint()) restOnSelection();
      return;
    }
    if ((event.target as Element).closest("a, button, [role='button'], [role='link']")) return;
    const { offset, at } = sourceMap()?.pointAt(event.clientX, event.clientY) ?? { offset: body.length, at: null };
    rest(offset, offset, null, at);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (showsSource) return;
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "a") {
      event.preventDefault();
      restOnAll();
      return;
    }
    // 选区还在浏览器手上（右键菜单关掉之后）：这一下按键的结果落进 textarea 之前先交过去。
    if (event.target === textareaRef.current || ["Meta", "Control", "Alt", "Shift", "Escape", "Tab"].includes(event.key)) return;
    restOnSelection();
  };

  /** 选着渲染好的字时，复制的是看到的样子，不是原文。 */
  const onCopy = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const picked = restingRef.current?.picked;
    if (showsSource || !picked) return false;
    event.preventDefault();
    writeRichCopy(event.clipboardData, picked.range, picked.text);
    return true;
  };

  /** 键盘 Tab 进来的：光标停在上次的位置，看不见就滚过去。 */
  const onFocus = (textarea: HTMLTextAreaElement) => {
    // 点进来的已经放好了；切去别的窗口再回来的，也还停在原处。
    if (showsSource || restingRef.current) return;
    const offset = textarea.selectionStart;
    rest(offset, offset, null);
    const preview = previewRef.current!;
    const area = preview.getBoundingClientRect();
    const at = sourceMap()?.caretAt(offset);
    if (at && (at.top < area.top || at.top + at.height > area.bottom)) preview.scrollTop += at.top - (area.top + area.height / 2);
  };

  const onBlur = (textarea: HTMLTextAreaElement) => {
    // 切去别的窗口再回来，焦点还在这儿：接着写，不收起来。
    if (document.activeElement === textarea) return;
    restingRef.current = null;
    clearDrawn();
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
        <div ref={previewRef} className="note-editor-preview" tabIndex={-1} onMouseDown={onMouseDown} onClick={onClick} onKeyDown={onKeyDown}>
          {rendered}
          {caret && <span ref={caretRef} className="note-caret" style={caret} aria-hidden="true" />}
        </div>
      )}
      <textarea
        ref={textareaRef}
        className={showsSource ? undefined : "is-behind"}
        aria-label="随手记正文"
        value={composing ?? body}
        placeholder="记下临时想法、路径、验证清单…"
        onChange={({ target: { value } }) => {
          reveal();
          if (composingRef.current) setComposing(value);
          else onChange(value);
        }}
        onSelect={({ currentTarget: { selectionStart, selectionEnd } }) => {
          const resting = restingRef.current;
          if (resting && (selectionStart !== resting.start || selectionEnd !== resting.end)) reveal();
        }}
        onKeyDown={onKeyDown}
        onCopy={onCopy}
        onCut={(event) => { if (onCopy(event) && !replacePicked("")) document.execCommand("delete"); }}
        onPaste={onPaste}
        onCompositionStart={onCompositionStart}
        onCompositionEnd={(event) => onCompositionEnd(event.currentTarget)}
        onFocus={(event) => onFocus(event.currentTarget)}
        onBlur={(event) => onBlur(event.currentTarget)}
      />
    </div>
  );
}
