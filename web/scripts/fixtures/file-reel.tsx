import { StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import type { CSSProperties } from "react";
import { ArtifactsInspector } from "../../src/files/ArtifactsInspector.tsx";
import { TaskFileLinks } from "../../src/components/TaskFileLink.tsx";
import { FileTreeInspector } from "../../src/files/FileTreeInspector.tsx";
import { FileViewPane } from "../../src/files/fileViewTab.tsx";
import { useFileView } from "../../src/files/useFileView.ts";
import { InspectorNavProvider } from "../../src/inspector/nav.tsx";
import "../../src/styles/global.css";

const TASK_ID = "task-1";

// 真实页面的两段：中间摊开一份产物，右边是生成物面板。翻页的那一串由面板在点开那一刻
// 给出（同一组的全部路径），所以两边必须都在，光挂一个查看器测不出。
//
// 文件树一起挂着：它那一层是图片和文本混着的，翻页不许翻出类别（图片跟图片一串）。
function Fixture() {
  const view = useFileView(TASK_ID);
  const [tab, setTab] = useState("artifacts");

  return (
    <div style={{ display: "flex", height: 640 }}>
      <div className="inspector-layout">
        <div className="inspector-layout__main" id="fixture-main">
          {view.filePath ? (
            <TaskFileLinks taskId={TASK_ID} onOpenFile={view.openFileAt} onOpenFolder={view.openFolder} onOpenError={() => undefined}>
              <FileViewPane taskId={TASK_ID} view={view} notify={() => undefined} />
            </TaskFileLinks>
          ) : (
            <p data-testid="center-empty" style={{ margin: "auto", color: "var(--faint)" }}>会话</p>
          )}
        </div>
        {/* 两块面板各占一条、竖着排：`.inspector-host` 是 row-reverse，多塞进去的东西会往左
            溢出，盖住中间栏的头带。 */}
        <aside
          id="fixture-inspector"
          className="inspector-host"
          style={{ "--inspector-width": "300px", flexDirection: "column" } as CSSProperties}
        >
          <InspectorNavProvider value={{ openTab: setTab, request: null, consume: () => undefined }}>
            <ArtifactsInspector
              taskId={TASK_ID}
              activePath={view.activePath}
              onOpenFile={view.openFile}
              notify={() => undefined}
            />
          </InspectorNavProvider>
          <output id="fixture-tab">{tab}</output>
          {/* 侧栏里随便一个输入框：翻页键不能在人打字的时候把图翻走。 */}
          <input id="fixture-input" aria-label="侧栏输入框" />
        </aside>
        <aside className="inspector-host" style={{ "--inspector-width": "300px" } as CSSProperties}>
          <FileTreeInspector
            notify={() => undefined}
            taskId={TASK_ID}
            activePath={view.activePath}
            onOpenFile={view.openFile}
          />
        </aside>
      </div>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <Fixture />
  </StrictMode>,
);
