// 算执行过程的一条线程。一次答一个：文件和算好的结果都留在它手上，不来回搬；同一条任务几处同时问的，前一个算好的后一个多半直接用上。
import { parentPort } from "node:worker_threads";
import { answer, type ProcessQuestion, type ProcessScene } from "./answer.js";

export type Call = { id: number; scene: ProcessScene; question: ProcessQuestion };
/** `json` 是现成的应答正文，没有就是 null。 */
export type Reply = { id: number; json: string | null } | { id: number; error: string };

const port = parentPort!;
let turn: Promise<void> = Promise.resolve();
port.on("message", ({ id, scene, question }: Call) => {
  turn = turn.then(async () => {
    let reply: Reply;
    try {
      const said = await answer(scene, question);
      reply = { id, json: said && JSON.stringify(said) };
    } catch (error) { reply = { id, error: error instanceof Error ? error.message : String(error) }; }
    port.postMessage(reply);
  });
});
