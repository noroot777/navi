// 整屏外壳里的两种「逃逸」：滚动区里没有带定位祖先的绝对定位元素（读屏专用的隐藏字段名那种），和 portal 直接挂在
// body 上、按页面坐标摆到一屏之外的浮层。两样都会把文档撑得比一屏高。
import { StrictMode } from "react";
import { createPortal } from "react-dom";
import { createRoot } from "react-dom/client";
import "../../src/styles/global.css";

const hidden = { position: "absolute", width: 1, height: 1, overflow: "hidden", clipPath: "inset(50%)" } as const;

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <main data-scroller style={{ height: "100%", overflow: "auto" }}>
      <div style={{ height: 1800 }} />
      <label>
        <button type="button" data-escaped style={hidden}>回顾由谁整理</button>
      </label>
      <div style={{ height: 1200 }} />
    </main>
    {createPortal(<div data-portal style={{ position: "absolute", top: 2600, left: 0, width: 10, height: 10 }} />, document.body)}
  </StrictMode>,
);
