import { useEffect, useRef, useState } from "react";
import { Select } from "../components/Select.tsx";
import { useBots } from "../bot/useBots.ts";
import { api } from "../lib/api.ts";

// 绑定卡里的一行：飞书单聊交给哪个 Bot（docs/bots.md §9）。在飞书里跟机器人单聊 = 跟这个 Bot 说话。
// 没绑也能先选好。没选过、或选的那个删了，服务端回的就是第一个建的 —— 所以 Bot 清单一变就重读一次，
// 不在前端自己猜默认值。
//
// 保存期间下拉锁住：两次保存同时在路上，后发的可能先落库，页面显示的和服务端存下的就不是同一个（审查实测）。
// 只认号挡得住迟到的回包，挡不住迟到的写入。失败退回的是服务端**确认过**的那一个，不是上一次还没存成的选择。
export function FeishuDmBotRow({ notify }: { notify: (message: string) => void }) {
  const { bots, ready } = useBots();
  // undefined = 还没读到；null = 服务端说一个 Bot 都没有。
  const [botId, setBotId] = useState<string | null | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  // 服务端最后确认过的那一个（读到的、或保存成功回来的）。
  const confirmed = useRef<string | null | undefined>(undefined);
  // 一次保存在路上：这期间读回来的可能早于这次写入，不采用（保存回来的那一份更新）。
  const pending = useRef(false);
  const seq = useRef(0);
  const botKeys = bots.map((bot) => bot.id).join(",");

  useEffect(() => {
    const mine = ++seq.current;
    api.feishuDmBot()
      .then((next) => {
        if (mine !== seq.current || pending.current) return;
        confirmed.current = next.botId; setBotId(next.botId); setError(null);
      })
      .catch((reason) => { if (mine === seq.current) setError(reason instanceof Error ? reason.message : "读取失败"); });
  }, [botKeys]);

  const choose = (next: string) => {
    if (pending.current) return;
    pending.current = true;
    setBotId(next);
    setSaving(true);
    api.setFeishuDmBot(next)
      .then((saved) => { confirmed.current = saved.botId; setBotId(saved.botId); setError(null); })
      .catch((reason) => {
        setBotId(confirmed.current);
        notify(reason instanceof Error ? reason.message : "保存失败");
      })
      .finally(() => { pending.current = false; setSaving(false); });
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
          disabled={loading || saving}
          options={bots.map((bot) => ({ value: bot.id, label: bot.name }))}
          onChange={choose}
        />
      )}
    </div>
  );
}
