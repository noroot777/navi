import { useEffect, useState } from "react";
import type { HubAuditEntry } from "@navi/shared/hub";
import { Button } from "../components/ui.tsx";
import { hubLocalApi } from "../hub/hubApi.ts";
import { shortWhen } from "../hub/hubVersion.ts";

const FIRST = 8;
const POLL_MS = 15_000;

/**
 * 经 Hub 做过的事（docs/hub.md 6.6 本机留账）：经 Hub 来的写操作和被拒的请求，新的在前。放行的读不记（服务端那边
 * 就不记）。先列最近几条，展开看最近 50 条。
 */
export function HubAuditCard() {
  const [entries, setEntries] = useState<HubAuditEntry[] | null>(null);
  const [all, setAll] = useState(false);

  useEffect(() => {
    let alive = true;
    const load = () => void hubLocalApi.audit(50).then((rows) => { if (alive) setEntries(rows); }, () => {});
    load();
    const timer = window.setInterval(load, POLL_MS);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, []);

  if (!entries) return null;
  const shown = all ? entries : entries.slice(0, FIRST);
  return (
    <section className="settings-section">
      <h2>经 Hub 做过的事</h2>
      <div className="settings-card">
        {entries.length === 0 ? (
          <div className="settings-row"><small>还没有。经 Hub 建任务、回复、验收、改设置、开终端，还有被拒的请求，都会记在这里。</small></div>
        ) : (
          <ul className="hub-audit">
            {shown.map((entry, index) => (
              <li key={`${entry.at}-${index}`} data-denied={entry.denied ? "yes" : "no"}>
                <time dateTime={entry.at}>{shortWhen(entry.at)}</time>
                <span>{entry.hubUser}</span>
                <code>{entry.method} {entry.path}</code>
                <span>{entry.denied ? `拒：${entry.denied}` : entry.status}</span>
              </li>
            ))}
          </ul>
        )}
        {entries.length > FIRST && !all ? (
          <div className="settings-row"><span /><Button variant="ghost" onClick={() => setAll(true)}>看最近 {entries.length} 条</Button></div>
        ) : null}
      </div>
    </section>
  );
}
