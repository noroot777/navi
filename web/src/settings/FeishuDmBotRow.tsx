import { useEffect, useRef, useState } from "react";
import { Select } from "../components/Select.tsx";
import { useBots } from "../bot/useBots.ts";
import { api } from "../lib/api.ts";

// 绑定卡里的一行：飞书单聊交给哪个 Bot（docs/bots.md §9）。在飞书里跟机器人单聊 = 跟这个 Bot 说话。
// 没绑也能先选好。没选过、或选的那个删了，服务端回的就是第一个建的 —— 所以 Bot 清单一变就重读一次，
// 不在前端自己猜默认值。读和写各领一个号，只认最后发起的那一下，免得迟到的旧回包把刚选的盖回去。
export function FeishuDmBotRow({ notify }: { notify: (message: string) => void }) {
  const { bots, ready } = useBots();
  // undefined = 还没读到；null = 服务端说一个 Bot 都没有。
  const [botId, setBotId] = useState<string | null | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const seq = useRef(0);
  const botKeys = bots.map((bot) => bot.id).join(",");

  useEffect(() => {
    const mine = ++seq.current;
    api.feishuDmBot()
      .then((next) => { if (mine === seq.current) { setBotId(next.botId); setError(null); } })
      .catch((reason) => { if (mine === seq.current) setError(reason instanceof Error ? reason.message : "读取失败"); });
  }, [botKeys]);

  const choose = (next: string) => {
    const mine = ++seq.current;
    const previous = botId;
    setBotId(next);
    api.setFeishuDmBot(next)
      .then((saved) => { if (mine === seq.current) { setBotId(saved.botId); setError(null); } })
      .catch((reason) => {
        if (mine === seq.current) setBotId(previous);
        notify(reason instanceof Error ? reason.message : "保存失败");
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
          disabled={loading}
          options={bots.map((bot) => ({ value: bot.id, label: bot.name }))}
          onChange={choose}
        />
      )}
    </div>
  );
}
