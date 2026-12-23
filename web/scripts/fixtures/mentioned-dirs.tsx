// 「文件都在 `docs` 下」之后写相对 `docs` 的路径，那几份也要点得开（见 components/mentionedDirs.ts）。
import { StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import { MarkdownBody } from "../../src/components/MarkdownBody.tsx";
import { TaskFileLinks } from "../../src/components/TaskFileLink.tsx";
import "../../src/styles/global.css";

const list = [
  "- 示意稿：`design/icis/2026-12-23-颗粒薪酬-完整页面示意.html`",
  "- 方案：`plans/14-颗粒功能维护优化方案.md:12`",
  "- 根上就有：`README.md`",
  "- 哪儿都没有：`plans/没写出来.md`",
].join("\n");

const MESSAGES = {
  linked: `文件都在 [\`docs\`](docs) 下：\n\n${list}`,
  plain: `文件都在 \`docs\` 下：\n\n${list}`,
  after: `${list}\n\n以上都在 \`docs/\` 里。`,
  unrelated: list,
};

function Fixture() {
  const [opened, setOpened] = useState("");
  return (
    <TaskFileLinks taskId="T1" onOpenFile={setOpened} onOpenFolder={setOpened} onOpenError={() => {}}>
      <output>{opened}</output>
      {Object.entries(MESSAGES).map(([name, text]) => <div key={name} className={name}><MarkdownBody text={text} /></div>)}
    </TaskFileLinks>
  );
}

createRoot(document.getElementById("root")!).render(<StrictMode><Fixture /></StrictMode>);
