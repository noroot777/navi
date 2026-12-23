// 必须是第一个 import：老版本存下的键要在任何模块读存储之前挪到新前缀（见 lib/storageRename.ts）。
import "./lib/storageRenameBoot.ts";
// 运行日志先于一切载入：页面是怎么进来的、后面没人接的报错，都要从第一刻开始记（lib/runtimeLog.ts）。
import "./lib/runtimeLog.ts";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "@fontsource-variable/inter";
// 真斜体字形,给对话框水印用(components/AgentPlate.tsx)。不引这份浏览器只会把正体
// 做切变合成假斜体,在水印那个字号下很明显。只有 latin 子集会实际下载。
import "@fontsource-variable/inter/wght-italic.css";
import "./styles/global.css";
// 配色开关在任何组件渲染之前就位(index.html 已经按镜像拨过一次，这里接管后续的翻面)。
import "./lib/theme.ts";
import "./lib/typography.ts";
import { App } from "./App.tsx";
import { AppCrash, ErrorBoundary } from "./components/ErrorBoundary.tsx";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <ErrorBoundary root fallback={(error) => <AppCrash error={error} />}>
      <App />
    </ErrorBoundary>
  </StrictMode>,
);
