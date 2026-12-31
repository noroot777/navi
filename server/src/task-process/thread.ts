// 执行过程在自己的线程里算：几兆的一条要占住一个核好一会儿，放在服务的主线程里，这期间谁的请求都没人应。
// 头一次有人问才起，没人问了就收掉（文件和算好的结果跟着放掉）；它自己崩了只带走在途的那几问，下一问另起一条。
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import type { ProcessQuestion, ProcessScene } from "./answer.js";
import type { Call, Reply } from "./worker.js";

const IDLE_MS = 2 * 60_000;

type Waiting = { resolve: (json: string | null) => void; reject: (error: Error) => void };
type Thread = { worker: Worker; waiting: Map<number, Waiting>; idle?: NodeJS.Timeout };
let thread: Thread | null = null;
let calls = 0;

function start(): Thread {
  // 跑源码的时候（tsx）线程也要 tsx 才读得懂 .ts。
  const source = import.meta.url.endsWith(".ts");
  const worker = new Worker(new URL(source ? "./worker.ts" : "./worker.js", import.meta.url), {
    ...(source ? { execArgv: ["--import", pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href] } : {}),
  });
  const mine: Thread = { worker, waiting: new Map() };
  const gone = (error: Error) => {
    if (thread === mine) thread = null;
    clearTimeout(mine.idle);
    for (const { reject } of mine.waiting.values()) reject(error);
    mine.waiting.clear();
  };
  worker.on("message", (reply: Reply) => {
    const one = mine.waiting.get(reply.id);
    mine.waiting.delete(reply.id);
    if (!mine.waiting.size) rest(mine);
    if ("error" in reply) one?.reject(new Error(reply.error));
    else one?.resolve(reply.json);
  });
  worker.on("error", (error) => gone(error instanceof Error ? error : new Error(String(error))));
  worker.on("exit", (code) => gone(new Error(`算执行过程的线程退出了（${code}）`)));
  return mine;
}

/** 手上没活了：不为它拖住进程退出，过一阵没人再问就收掉。 */
function rest(mine: Thread): void {
  mine.worker.unref();
  clearTimeout(mine.idle);
  mine.idle = setTimeout(() => {
    if (thread === mine) thread = null;
    void mine.worker.terminate();
  }, IDLE_MS);
  mine.idle.unref();
}

/** 答的是现成的应答正文；没有就是 null。 */
export function askProcess(scene: ProcessScene, question: ProcessQuestion): Promise<string | null> {
  const mine = thread ??= start();
  clearTimeout(mine.idle);
  mine.worker.ref();
  return new Promise((resolve, reject) => {
    const id = calls += 1;
    mine.waiting.set(id, { resolve, reject });
    mine.worker.postMessage({ id, scene, question } satisfies Call);
  });
}
