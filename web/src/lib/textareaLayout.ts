/** 照着抄才能跟 textarea 在同一个字上折行的那几样。 */
const COPIED = [
  "font-family", "font-size", "font-weight", "font-style", "font-variant", "font-stretch", "font-feature-settings",
  "line-height", "letter-spacing", "word-spacing", "tab-size", "text-indent", "word-break",
  "padding-top", "padding-right", "padding-bottom", "padding-left",
];

/**
 * textarea 里某个字画在多高（那一行的正中，从内容顶上算起，不减滚动量），以及此刻露在最上面的是哪一行。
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
  const centerOf = (at: number) => {
    const line = lines.findLast((item) => item.start <= at)!;
    const char = Math.max(0, Math.min(at - line.start, line.text.length - 1));
    const range = document.createRange();
    range.setStart(line.element.firstChild!, char);
    range.setEnd(line.element.firstChild!, char + 1);
    const rect = range.getBoundingClientRect();
    return rect.top + rect.height / 2 - origin;
  };
  const top = lines.find((line) => line.element.getBoundingClientRect().bottom - origin > textarea.scrollTop) ?? lines[0]!;
  const layout = { center: centerOf(offset), top: { offset: top.start, center: centerOf(top.start) } };
  mirror.remove();
  return layout;
}
