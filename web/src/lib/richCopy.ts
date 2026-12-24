/** 界面自己加的东西（复制按钮、图标），复制出去不带。 */
const CHROME = "button, [aria-hidden='true']";

/** 把渲染好的一段放进剪贴板：纯文字照屏幕上看到的，富文本只留结构，不带这边的样式类名。 */
export function writeRichCopy(clipboard: DataTransfer, range: Range, text: string): void {
  const holder = document.createElement("div");
  holder.append(range.cloneContents());
  holder.querySelectorAll(CHROME).forEach((element) => element.remove());
  for (const element of holder.querySelectorAll("*")) {
    for (const { name } of [...element.attributes]) {
      if (name === "class" || name === "id" || name === "style" || name.startsWith("data-")) element.removeAttribute(name);
    }
  }
  clipboard.setData("text/plain", text);
  clipboard.setData("text/html", holder.innerHTML);
}
