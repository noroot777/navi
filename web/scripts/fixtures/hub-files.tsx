// 经 Hub 打开时任务目录里的文件（断言在 test-hub-files-dom.mjs）。真的 AuthGate、正文、查看器和侧栏两格，接口由测试打桩。
//   ?machine=<编号>  这个文档是哪一台的。
import "../../src/lib/storageRenameBoot.ts";
import { StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import "../../src/styles/global.css";
import { AuthGate } from "../../src/auth/AuthGate.tsx";
import { MarkdownBody } from "../../src/components/MarkdownBody.tsx";
import { TaskFileLinks } from "../../src/components/TaskFileLink.tsx";
import { ArtifactsInspector } from "../../src/files/ArtifactsInspector.tsx";
import { FileTreeInspector } from "../../src/files/FileTreeInspector.tsx";
import { FileViewer } from "../../src/files/FileViewer.tsx";
import { FolderViewer } from "../../src/files/FolderViewer.tsx";
import { useFileView } from "../../src/files/useFileView.ts";

const TASK = "T1";
const TEXT = [
  "写好了 `docs/plan.md`，放在 `docs/`。",
  "网页在 [首页](site/index.html)，还有 [手册](docs/guide.pdf)、[周报](docs/周报.docx)、[日志](docs/big.txt)。",
  "成片在 [成片](/Users/someone/Movies/demo.mov)。",
].join("\n\n");

function Workspace() {
  const view = useFileView(TASK);
  const [side, setSide] = useState<"artifacts" | "tree">("artifacts");
  const [notice, setNotice] = useState("");
  const notify = (message: string) => { setNotice(""); setTimeout(() => setNotice(message)); };
  return (
    <main style={{ display: "flex", flexDirection: "column", height: "100dvh" }}>
      <output id="notice" style={{ position: "fixed", bottom: 0 }}>{notice}</output>
      <section id="message" style={{ padding: 16 }}>
        <TaskFileLinks taskId={TASK} onOpenFile={view.openFileAt} onOpenFolder={view.openFolder} onOpenError={notify}>
          <MarkdownBody text={TEXT} />
        </TaskFileLinks>
      </section>
      <section id="viewer" style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column" }}>
        {view.filePath && <FileViewer taskId={TASK} path={view.filePath} anchor={view.anchor} onToggleZoom={view.toggleZoom} onClose={view.close} notify={notify} />}
        {view.folderPath && <FolderViewer taskId={TASK} path={view.folderPath} onToggleZoom={view.toggleZoom} onOpenFile={view.openFile} onOpenFolder={view.openFolder} onClose={view.close} notify={notify} />}
      </section>
      <section id="side" style={{ height: 220, overflow: "auto" }}>
        <button type="button" onClick={() => setSide(side === "tree" ? "artifacts" : "tree")}>换一格</button>
        {side === "artifacts"
          ? <ArtifactsInspector taskId={TASK} activePath={view.activePath} onOpenFile={view.openFile} notify={notify} />
          : <FileTreeInspector taskId={TASK} activePath={view.activePath} onOpenFile={view.openFile} notify={notify} />}
      </section>
    </main>
  );
}

createRoot(document.getElementById("root")!).render(<StrictMode><AuthGate><Workspace /></AuthGate></StrictMode>);
