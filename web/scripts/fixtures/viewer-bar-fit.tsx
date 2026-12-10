import { StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import { FileViewer } from "../../src/files/FileViewer.tsx";
import { FolderViewer } from "../../src/files/FolderViewer.tsx";
import { ScmDiffViewer } from "../../src/scm/ScmDiffViewer.tsx";
import "../../src/styles/global.css";

// 三种查看器各摆一块，宽度由页面上的 `?width=` 定（右侧面板最窄时内容区只剩两百来像素）。
// 文件那块是最挤的组合：一份网页（看源码 + 在浏览器中打开）、在一组里能翻、还能切去看改动。
const width = Number(new URLSearchParams(location.search).get("width") ?? "200");
const REEL = ["pages/a.html", "pages/index.html", "pages/c.html"];

function Box({ id, children }: { id: string; children: React.ReactNode }) {
  return (
    <div data-testid={id} style={{ width, height: 220, display: "flex", overflow: "hidden", border: "1px solid var(--line2)" }}>
      {children}
    </div>
  );
}

function Fixture() {
  const [path, setPath] = useState("pages/index.html");
  const [zoomed, setZoomed] = useState(false);
  const [closed, setClosed] = useState<string[]>([]);
  const close = (id: string) => () => setClosed((list) => [...list, id]);
  return (
    <main style={{ display: "grid", gap: 12, padding: 8 }}>
      <Box id="file">
        {!closed.includes("file") && (
          <FileViewer
            taskId="fixture-task"
            path={path}
            reel={REEL}
            onStep={(delta) => setPath((current) => REEL[(REEL.indexOf(current) + delta + REEL.length) % REEL.length])}
            zoomed={zoomed}
            onToggleZoom={() => setZoomed((value) => !value)}
            onExitZoom={() => setZoomed(false)}
            onOpenDiff={() => undefined}
            onClose={close("file")}
            notify={() => undefined}
          />
        )}
      </Box>
      <Box id="diff">
        {!closed.includes("diff") && (
          <ScmDiffViewer
            taskId="fixture-task"
            path="src/a-rather-long-file-name.ts"
            source="unstaged"
            origPath={null}
            onToggleZoom={() => undefined}
            onOpenFile={() => undefined}
            onClose={close("diff")}
          />
        )}
      </Box>
      <Box id="folder">
        {!closed.includes("folder") && (
          <FolderViewer
            taskId="fixture-task"
            path="src"
            onToggleZoom={() => undefined}
            onOpenFile={() => undefined}
            onOpenFolder={() => undefined}
            onClose={close("folder")}
            notify={() => undefined}
          />
        )}
      </Box>
    </main>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <Fixture />
  </StrictMode>,
);
