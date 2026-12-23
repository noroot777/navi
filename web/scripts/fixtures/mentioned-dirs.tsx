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

// 目录和路径之间夹着的词和文件链接再多，也不能把目录挤掉。
const words = Array.from({ length: 60 }, (_, index) => `\`field_${index}\``).join("、");
const refs = Array.from({ length: 60 }, (_, index) => `[文件 ${index}](docs/ref/f${index}.md)`).join("、");

const MESSAGES = {
  linked: `文件都在 [\`docs\`](docs) 下：\n\n${list}`,
  plain: `文件都在 \`docs\` 下：\n\n${list}`,
  after: `${list}\n\n以上都在 \`docs/\` 里。`,
  crowded: `文件都在 \`docs\` 下。${words}\n\n${list}`,
  crowdedByLinks: `文件都在 \`docs\` 下。${refs}\n\n${list}`,
  dotted: `文件都在 \`docs/v2.beta\` 下：\n\n${list}`,
  unrelated: list,
};

function Fixture() {
  const [opened, setOpened] = useState("");
  return (
    <TaskFileLinks taskId="T1" onOpenFile={setOpened} onOpenFolder={setOpened} onOpenError={() => {}}>
      <output>{opened}</output>
      <div style={{ height: "90vh", overflow: "auto" }}>
        {Object.entries(MESSAGES).map(([name, text]) => <div key={name} className={name}><MarkdownBody text={text} /></div>)}
      </div>
    </TaskFileLinks>
  );
}

createRoot(document.getElementById("root")!).render(<StrictMode><Fixture /></StrictMode>);
