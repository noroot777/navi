/** 照着抄才能跟 textarea 在同一个字上折行的那几样。 */
const COPIED = [
  "font-family", "font-size", "font-weight", "font-style", "font-variant", "font-stretch", "font-feature-settings",
  "line-height", "letter-spacing", "word-spacing", "tab-size", "text-indent", "word-break",
  "padding-top", "padding-right", "padding-bottom", "padding-left",
];

/**
 * textarea 里某个字画在多高（那一行的正中，从内容顶上算起，不减滚动量），以及此刻露在最上面的那一行
 * （按折行后看到的行算，一大段没有换行的字也认得出看到了哪儿）从哪个字开始。
 *
 * textarea 不告诉人它把字画在哪儿，只能照它的字体和宽度另排一份来量，量完就拆。
 */
export function textareaLayout(textarea: HTMLTextAreaElement, offset: number): {
  center: number;
  top: { offset: number; center: number };
} {
  const computed = getComputedStyle(textarea);
  const mirror = document.createElement("div");
  for (const name of COPIED) mirror.style.setProperty(name, computed.getPropertyValue(name));
  Object.assign(mirror.style, {
    position: "fixed", top: "0", left: "0", visibility: "hidden", boxSizing: "border-box",
    width: `${textarea.clientWidth}px`, whiteSpace: "pre-wrap", overflowWrap: "break-word",
  });
  let start = 0;
  const lines = textarea.value.split("\n").map((text) => {
    const element = document.createElement("div");
    element.textContent = text || "​";
    mirror.append(element);
    const line = { start, text, element };
    start += text.length + 1;
    return line;
  });
  document.body.append(mirror);
  const origin = mirror.getBoundingClientRect().top;
  const centerIn = (line: (typeof lines)[number], at: number) => {
    const char = Math.max(0, Math.min(at, line.text.length - 1));
    const range = document.createRange();
    range.setStart(line.element.firstChild!, char);
    range.setEnd(line.element.firstChild!, char + 1);
    const rect = range.getBoundingClientRect();
    return rect.top + rect.height / 2 - origin;
  };
  const line = lines.findLast((item) => item.start <= offset)!;
  const topLine = lines.find((item) => item.element.getBoundingClientRect().bottom - origin > textarea.scrollTop) ?? lines[0]!;
  // 这一段里第一个露出半行以上的字：越往后画得越低，二分就够。
  let first = 0;
  for (let end = Math.max(0, topLine.text.length - 1); first < end;) {
    const middle = (first + end) >> 1;
    if (centerIn(topLine, middle) >= textarea.scrollTop) end = middle;
    else first = middle + 1;
  }
  const layout = {
    center: centerIn(line, offset - line.start),
    top: { offset: topLine.start + first, center: centerIn(topLine, first) },
  };
  mirror.remove();
  return layout;
}
