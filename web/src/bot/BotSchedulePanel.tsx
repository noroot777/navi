import { useState } from "react";
import type { BotView } from "@navi/shared/bot";
import { BOT_SCHEDULE_MESSAGE_MAX, type BotSchedule } from "@navi/shared/bot-schedule";
import { Pause, PencilSimple, Play, Trash } from "@phosphor-icons/react";
import { api } from "../lib/api.ts";
import { localeDateTime } from "../lib/localeFormat.ts";
import { useLeaveHold } from "../lib/leaveGuard.ts";
import type { Notify } from "../lib/notify.ts";
import { DEFAULT_CRON, ScheduleFields, scheduleValidationError, toLocalDateTime, type ScheduleKind } from "../components/ScheduleControl.tsx";
import { useBotSnapshot } from "./useBotSnapshot.ts";

// 定时面板（docs/bots.md §5）：Bot 用工具给自己建的定时全列在这里，能暂停、改、删。新建靠在对话里跟它说。
// 列表走 useBotSnapshot：Bot 建了、另一页改了、到点跑掉一班（服务端都发 bot.schedules），断线回来，都重读。

const WEEKDAY = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
const pad = (value: string) => value.padStart(2, "0");

/** 常见的几种周期说成人话，别的照写 cron。 */
export function cronText(cron: string): string {
  const [minute, hour, day, month, week] = cron.trim().split(/\s+/);
  const plain = (value?: string) => !!value && /^\d+$/.test(value);
  if (plain(minute) && plain(hour) && day === "*" && month === "*") {
    const time = `${pad(hour!)}:${pad(minute!)}`;
    if (week === "*") return `每天 ${time}`;
    if (week === "1-5") return `工作日 ${time}`;
    if (plain(week) && Number(week) <= 7) return `每${WEEKDAY[Number(week) % 7]} ${time}`;
  }
  if (plain(minute) && hour === "*" && day === "*" && month === "*" && week === "*") return `每小时第 ${minute} 分`;
  return cron;
}

function whenText(schedule: BotSchedule): string {
  if (schedule.kind === "cron") return cronText(schedule.cron ?? "");
  return schedule.at ? localeDateTime(schedule.at) : "";
}

export function BotSchedulePanel({ bot, notify }: { bot: BotView; notify: Notify }) {
  const schedules = useBotSnapshot<BotSchedule[]>(bot.id, () => api.botSchedules(bot.id), (event) =>
    event.type === "bot.schedules" && event.botId === bot.id ? "reread" : null);
  const rows = schedules.value;
  const [editing, setEditing] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<string | null>(null);

  // 回执先摆上（改的那一条换成回来的样子、删的那一条拿掉），再读一趟对齐；没成就照说原因、重读。
  const act = async (run: () => Promise<(current: BotSchedule[]) => BotSchedule[]>) => {
    try {
      const update = await run();
      if (rows) schedules.commit(update(rows));
      return true;
    } catch (reason) {
      notify(reason instanceof Error ? reason.message : String(reason));
      void schedules.reread();
      return false;
    }
  };
  const patch = (scheduleId: string, body: Parameters<typeof api.patchBotSchedule>[2]) => act(async () => {
    const saved = await api.patchBotSchedule(bot.id, scheduleId, body);
    return (current) => current.map((row) => row.id === saved.id ? saved : row);
  });
  const remove = (scheduleId: string) => act(async () => {
    await api.deleteBotSchedule(bot.id, scheduleId);
    return (current) => current.filter((row) => row.id !== scheduleId);
  });

  return (
    <div className="bot-side-body">
      {rows && !rows.length && <p className="bot-side-empty">还没有定时。在对话里跟 {bot.name} 说「每天 9 点……」就会建一条。</p>}
      <ul className="bot-side-list">
        {rows?.map((schedule) => editing === schedule.id ? (
          <li key={schedule.id} className="bot-schedule is-editing">
            <ScheduleEditor schedule={schedule} onCancel={() => setEditing(null)}
              onSave={async (body) => { if (await patch(schedule.id, body)) setEditing(null); }} />
          </li>
        ) : (
          <li key={schedule.id} className={`bot-schedule${schedule.enabled ? "" : " is-paused"}`}>
            <span className="bot-schedule-when">{whenText(schedule)}{!schedule.enabled && " · 已暂停"}</span>
            <span className="bot-schedule-message">{schedule.message}</span>
            {schedule.enabled && schedule.nextRunAt && <span className="bot-schedule-next">下次 {localeDateTime(schedule.nextRunAt)}{bot.paused ? "（Bot 已暂停，到点不跑）" : ""}</span>}
            {deleting === schedule.id ? (
              <span className="bot-schedule-confirm">
                删掉这条定时？
                <button type="button" className="bot-text-button is-danger" onClick={() => void remove(schedule.id)}>删除</button>
                <button type="button" className="bot-text-button" onClick={() => setDeleting(null)}>取消</button>
              </span>
            ) : (
              <span className="bot-memory-actions">
                <button type="button" className="bot-icon-button" aria-label={schedule.enabled ? "暂停" : "恢复"}
                  onClick={() => void patch(schedule.id, { enabled: !schedule.enabled })}>
                  {schedule.enabled ? <Pause size={13} /> : <Play size={13} />}
                </button>
                <button type="button" className="bot-icon-button" aria-label="改" onClick={() => setEditing(schedule.id)}><PencilSimple size={13} /></button>
                <button type="button" className="bot-icon-button" aria-label="删" onClick={() => setDeleting(schedule.id)}><Trash size={13} /></button>
              </span>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}

function ScheduleEditor({ schedule, onSave, onCancel }: {
  schedule: BotSchedule;
  onSave: (patch: { kind: ScheduleKind; at?: string; cron?: string; message: string }) => Promise<void>;
  onCancel: () => void;
}) {
  const [kind, setKind] = useState<ScheduleKind>(schedule.kind);
  const [at, setAt] = useState(schedule.at ? toLocalDateTime(schedule.at) : "");
  const [cron, setCron] = useState(schedule.cron ?? DEFAULT_CRON);
  const [message, setMessage] = useState(schedule.message);
  useLeaveHold(message !== schedule.message || cron !== (schedule.cron ?? DEFAULT_CRON) || kind !== schedule.kind
    || at !== (schedule.at ? toLocalDateTime(schedule.at) : ""), "没保存的定时");
  const [busy, setBusy] = useState(false);
  const problem = scheduleValidationError(kind, at, cron) ?? (!message.trim() ? "要写到点做什么" : null);
  const save = () => {
    if (problem) return;
    setBusy(true);
    // 一次性的时间带上时区（Z）：服务端不替你猜是哪个时区的九点。
    void onSave(kind === "once" ? { kind, at: new Date(at).toISOString(), message: message.trim() } : { kind, cron: cron.trim(), message: message.trim() })
      .finally(() => setBusy(false));
  };
  return (
    <>
      <div className="bot-schedule-kind" role="radiogroup" aria-label="定时方式">
        {(["cron", "once"] as const).map((value) => (
          <button key={value} type="button" role="radio" aria-checked={kind === value} onClick={() => setKind(value)}>
            {value === "cron" ? "周期" : "一次"}
          </button>
        ))}
      </div>
      <ScheduleFields kind={kind} at={at} cron={cron} disabled={busy} onAtChange={setAt} onCronChange={setCron} />
      {kind === "cron" && cron.trim() && <span className="bot-schedule-next">{cronText(cron)}</span>}
      <textarea className="bot-side-input" rows={3} maxLength={BOT_SCHEDULE_MESSAGE_MAX} value={message} aria-label="到点做什么"
        onChange={(event) => setMessage(event.target.value)} />
      <span className="bot-schedule-confirm">
        <button type="button" className="bot-text-button" disabled={busy || !!problem} onClick={save}>保存</button>
        <button type="button" className="bot-text-button" disabled={busy} onClick={onCancel}>取消</button>
        {problem && <span className="bot-side-error">{problem}</span>}
      </span>
    </>
  );
}
