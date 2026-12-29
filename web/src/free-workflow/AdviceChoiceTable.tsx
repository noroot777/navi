import type { AdviceQuestion } from "@navi/shared/review-advice";

/**
 * 顾问摆的那几个选项：一行一个，三列——选什么、你会看到什么变化、你会失去什么。列名只在最上面写一次；窄了每个
 * 选项自己堆成三行，列名跟着那一格走（advice.css）。
 *
 * 给了 `onPick` 就是能选的（回复框顶上那一块），一行就是一颗键，再点一下取消；不给就是记录，`chosen` 那一行打勾。
 */
export function AdviceChoiceTable({ question, chosen, pressed, held, onPick }: {
  question: AdviceQuestion;
  /** 记录里用户当时选的是第几个（从 1 起）。 */
  chosen?: number | null;
  pressed?: number | null;
  /** 此刻按不动。 */
  held?: boolean;
  onPick?: (choice: number) => void;
}) {
  return (
    <div className={`advice-choices${onPick ? " is-pickable" : ""}`} role={onPick ? "group" : undefined} aria-label={onPick ? "选一个" : undefined}>
      <div className="advice-choice-head" aria-hidden="true"><span /><span>你会看到</span><span>你会失去</span></div>
      {question.choices.map((choice, index) => {
        const at = index + 1;
        const cells = (
          <>
            <b>{choice.label}{at === chosen && <em>你选的</em>}</b>
            <span><i>你会看到</i>{choice.sees}</span>
            <span><i>你会失去</i>{choice.loses}</span>
            {at === question.recommended && <small>推荐：{question.recommendReason}</small>}
          </>
        );
        return onPick
          ? <button key={at} type="button" className="advice-choice" aria-pressed={pressed === at} disabled={held} onClick={() => onPick(at)}>{cells}</button>
          : <div key={at} className={`advice-choice${at === chosen ? " is-chosen" : ""}`}>{cells}</div>;
      })}
    </div>
  );
}
