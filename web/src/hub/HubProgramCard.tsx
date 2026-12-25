import { useCallback, useEffect, useRef, useState } from "react";
import type { HubProgramView } from "@navi/shared/hub";
import { Button } from "../components/ui.tsx";
import { ApiError } from "../lib/apiClient.ts";
import { coalescedReader } from "../lib/coalescedReader.ts";
import type { Notify } from "../lib/notify.ts";
import { reportPageReload } from "../lib/runtimeLog.ts";
import { ConfirmDialog } from "../task-detail/ConfirmDialog.tsx";
import { hubAccountApi } from "./hubApi.ts";

const POLL_MS = 1_500;
/** 网络慢时一次答复要很久，慢到的照样采用（coalescedReader）。 */
const READ_TIMEOUT_MS = 45_000;
/** 断开这么久还没回来，才说可能出事了：起不来自动退回要试两次，每次最多等 100 秒。 */
const LOST_MS = 5 * 60_000;

/** 更新走到哪一步，说给人听。 */
function progressOf(update: NonNullable<HubProgramView["update"]>): string {
  if (update.phase === "installing") return "正在安装";
  if (update.phase === "restarting") return "正在重启";
  return update.total ? `正在下载 ${Math.floor((update.received / update.total) * 100)}%` : "正在下载";
}

/**
 * Hub 自己那一页上，管理员更新 Hub 程序的那张卡（docs/hub.md 10.6）。
 *
 * 更新中每 1.5 秒问一次。重启那几秒 Hub 答不了，问不到就当它还在重启；再问到时版本变了就整页重新载入，这一页的代码也是
 * Hub 自带的，得换成新的那份。没换成的（下载失败、起不来退回了），原因由 Hub 记着，一直在这一行上。
 */
export function HubProgramCard({ notify }: { notify: Notify }) {
  const [view, setView] = useState<HubProgramView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [reading, setReading] = useState(true);
  const [confirming, setConfirming] = useState(false);
  const [lost, setLost] = useState(false);
  /** 打开这一页时 Hub 是哪一版：之后答的不是它，就是更新成了。 */
  const opened = useRef<string | null>(null);

  const read = useCallback(async () => {
    setReading(true);
    try {
      const next = await hubAccountApi.program();
      opened.current ??= next.version;
      setView(next);
      setError(null);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "读不出 Hub 的版本");
    } finally {
      setReading(false);
    }
  }, []);
  useEffect(() => { void read(); }, [read]);

  const updating = !!view?.update;
  useEffect(() => {
    if (!updating) return undefined;
    let answered = Date.now();
    const reader = coalescedReader(hubAccountApi.programProgress, (next) => {
      answered = Date.now();
      if (next.version !== opened.current) {
        reportPageReload("hub-update");
        window.location.reload();
        return;
      }
      setLost(false);
      setView(next);
      // 停下来了、版本没变：没换成。盯进度的答复不带最新是哪一版，补查一次才知道还能不能再点。
      if (!next.update) void read();
    }, { timeoutMs: READ_TIMEOUT_MS });
    const timer = window.setInterval(() => {
      const silent = Date.now() - answered;
      if (silent > POLL_MS * 4) setView((now) => now?.update && now.update.phase !== "restarting" ? { ...now, update: { ...now.update, phase: "restarting" } } : now);
      if (silent > LOST_MS) setLost(true);
      reader.reload();
    }, POLL_MS);
    return () => {
      window.clearInterval(timer);
      reader.close();
    };
  }, [updating, read]);

  const start = async (version: string) => {
    setConfirming(false);
    try {
      setView(await hubAccountApi.updateProgram(version));
    } catch (reason) {
      notify(reason instanceof Error ? reason.message : "没能开始更新");
      // 别人刚点过、最新版变了：照 Hub 此刻说的重画。
      if (reason instanceof ApiError) void read();
    }
  };

  const unknown = view && !view.blocked && view.latest === null ? "还不知道有没有新版本" : null;
  const problem = error ?? view?.checkError ?? unknown;
  return (
    <section className="settings-section">
      <h2>Hub 程序</h2>
      <div className="settings-card">
        <div className="settings-row">
          <div>
            <b>{view?.update ? `正在更新到 ${view.update.version}` : view?.version ?? (view ? "不知道是哪一版" : "Navi")}</b>
            {view?.update ? (
              <small role="status">{lost ? <>Hub 一直没回来，到服务器上看 <code>journalctl -u navi</code></> : progressOf(view.update)}</small>
            ) : reading ? (
              <small>正在看有没有新版本</small>
            ) : problem ? (
              <small className="hub-error">{problem}</small>
            ) : view && (
              <small>{view.blocked ?? (view.canUpdate ? `可以更新到 ${view.latest}` : "已经是最新版")}</small>
            )}
            {view?.failure && !view.update && <small className="hub-error">上次没更新成：{view.failure.error}</small>}
          </div>
          {view?.update || reading ? null : problem ? (
            <Button variant="secondary" onClick={() => void read()}>重试</Button>
          ) : view?.canUpdate && (
            <Button variant="secondary" onClick={() => setConfirming(true)}>更新</Button>
          )}
        </div>
      </div>
      {confirming && view?.latest && (
        <ConfirmDialog
          title={`把 Hub 更新到 ${view.latest}`}
          message="装好后 Hub 会重启，大家的页面断开几秒，再自动连回来。各人电脑上的任务照常跑。"
          confirmLabel="更新"
          onConfirm={() => void start(view.latest!)}
          onClose={() => setConfirming(false)}
        />
      )}
    </section>
  );
}
