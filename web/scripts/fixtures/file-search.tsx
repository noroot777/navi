import { StrictMode, useState, type CSSProperties } from "react";
import { createRoot } from "react-dom/client";
import { FileTreeInspector } from "../../src/files/FileTreeInspector.tsx";
import { FileViewer } from "../../src/files/FileViewer.tsx";
import { useFileView } from "../../src/files/useFileView.ts";
import "../../src/styles/global.css";

const TASK_ID = "task-1";

// 真实页面里「文件」和「查看」是同一栏的两格，点开文件那一刻文件这一格就卸载了；这里照样
// 二选一地渲染，关掉查看才回来——搜索的现场活不活得过这一趟只有这样才测得出。
function Fixture() {
  const view = useFileView(TASK_ID);
  const [toast, setToast] = useState("");
  return (
    <aside className="inspector-host" style={{ "--inspector-width": "340px", height: 560, flexDirection: "column", marginLeft: 0 } as CSSProperties}>
      <output data-testid="opened">{view.diff ? `diff:${view.diff.path}` : view.filePath ?? ""}</output>
      <output data-testid="toast">{toast}</output>
      {view.filePath ? (
        <FileViewer
          taskId={TASK_ID}
          path={view.filePath}
          anchor={view.anchor}
          reel={view.reel}
          onStep={view.stepFile}
          onClose={view.close}
          notify={() => undefined}
        />
      ) : view.diff ? (
        <button type="button" onClick={view.close}>关闭对比</button>
      ) : (
        <FileTreeInspector
          taskId={TASK_ID}
          activePath={view.activePath}
          onOpenFile={view.openFile}
          onOpenLine={view.openFileAtLine}
          onOpenDiff={view.openDiff}
          notify={setToast}
        />
      )}
    </aside>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <Fixture />
  </StrictMode>,
);
