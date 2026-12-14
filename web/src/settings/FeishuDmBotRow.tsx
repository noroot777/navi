import { useCallback, useEffect, useRef, useState } from "react";
import { Select } from "../components/Select.tsx";
import { useBots } from "../bot/useBots.ts";
import { api } from "../lib/api.ts";

// 绑定卡里的一行：飞书单聊交给哪个 Bot（docs/bots.md §9）。在飞书里跟机器人单聊 = 跟这个 Bot 说话。
// 没绑也能先选好。没选过、或选的那个删了，服务端回的就是第一个建的 —— 所以 Bot 清单一变就重读一次，
// 不在前端自己猜默认值。
//
// 保存期间下拉锁住：两次保存同时在路上，后发的可能先落库，页面显示的和服务端存下的就不是同一个（审查实测）。
//
// 读和写共用一个号（version）：每发一次读或写都领一个新号，回包只有号还是最新的才采用 —— 写一开始就作废
// 之前发出、还在路上的读（它可能早于这次写入，晚回来会把刚存下的选择盖回去，审查实测）。保存期间 Bot 清单
// 变了不当场读（那一读也可能早于写入落库），等保存落定再读一次。失败退回的是服务端**确认过**的那一个
// （confirmed 只认号最新的回包），不是上一次还没存成的选择，也不是一份过期的读。
export function FeishuDmBotRow({ notify }: { notify: (message: string) => void }) {
  const { bots, ready } = useBots();
  // undefined = 还没读到；null = 服务端说一个 Bot 都没有。
  const [botId, setBotId] = useState<string | null | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  // busy 画锁住的下拉；saving 是同一件事的同步判据（回调里读 state 会读到旧值）。
  const [busy, setBusy] = useState(false);
  const saving = useRef(false);
  // 服务端最后确认过的那一个（号最新的读、或保存成功回来的）。
  const confirmed = useRef<string | null | undefined>(undefined);
  const version = useRef(0);
  // 保存在路上时清单变了：落定之后补读一次。
  const rereadAfterSave = useRef(false);
  const botKeys = bots.map((bot) => bot.id).join(",");

  const read = useCallback(() => {
    if (saving.current) { rereadAfterSave.current = true; return; }
    const mine = ++version.current;
    api.feishuDmBot()
      .then((next) => {
        if (mine !== version.current) return;
        confirmed.current = next.botId; setBotId(next.botId); setError(null);
      })
      .catch((reason) => { if (mine === version.current) setError(reason instanceof Error ? reason.message : "读取失败"); });
  }, []);

  useEffect(read, [botKeys, read]);

  const choose = (next: string) => {
    if (saving.current) return;
    saving.current = true;
    const mine = ++version.current;
    setBotId(next);
    setBusy(true);
    api.setFeishuDmBot(next)
      .then((saved) => {
        if (mine !== version.current) return;
        confirmed.current = saved.botId; setBotId(saved.botId); setError(null);
      })
      .catch((reason) => {
        if (mine === version.current) setBotId(confirmed.current);
        notify(reason instanceof Error ? reason.message : "保存失败");
      })
      .finally(() => {
        saving.current = false;
        setBusy(false);
        if (rereadAfterSave.current) { rereadAfterSave.current = false; read(); }
      });
  };

  // 读失败也放开下拉：选一个就是写一次，写成功了自然知道现在交给谁。
  const loading = !ready || (botId === undefined && !error);
  return (
    <div className="settings-row">
      <div>
        <b>单聊交给</b>
        {error && <small className="feishu-warn">没读到现在交给谁：{error}</small>}
      </div>
      {ready && !bots.length ? (
        <span>还没有 Bot，先在左侧窄栏新建一个</span>
      ) : (
        <Select
          value={botId ?? ""}
          label="单聊交给"
          placeholder={loading ? "读取中…" : "选一个 Bot"}
          disabled={loading || busy}
          options={bots.map((bot) => ({ value: bot.id, label: bot.name }))}
          onChange={choose}
        />
      )}
    </div>
  );
}
