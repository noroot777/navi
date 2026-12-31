// 执行过程在自己的线程里算：几兆的一条要占住一个核好一会儿，放在服务的主线程里，这期间谁的请求都没人应。
// 线程有好几条，一条任务只在一条上算，慢的那条任务只让它自己等。头一次有人问才起，没人问了就收掉（文件和算好的
// 结果跟着放掉）；哪条自己崩了只带走在途的那几问，下一问另起一条。
import { createRequire } from "node:module";
import { availableParallelism } from "node:os";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import type { ProcessQuestion, ProcessScene } from "./answer.js";
import type { Call, Reply } from "./worker.js";

const IDLE_MS = 2 * 60_000;
/** 最多几条线程。前面的都忙着才起下一条，平时就一条。 */
const MOST = Math.min(4, Math.max(2, availableParallelism() - 1));

type Waiting = { taskId: string; resolve: (json: string | null) => void; reject: (error: Error) => void };
type Thread = { worker: Worker; waiting: Map<number, Waiting>; idle?: NodeJS.Timeout };
const threads = new Set<Thread>();
/** 每条任务上一问是谁答的：它手上多半还留着算好的。 */
const homes = new Map<string, Thread>();
let calls = 0;

function start(): Thread {
  // 跑源码的时候（tsx）线程也要 tsx 才读得懂 .ts。
  const source = import.meta.url.endsWith(".ts");
  const worker = new Worker(new URL(source ? "./worker.ts" : "./worker.js", import.meta.url), {
    ...(source ? { execArgv: ["--import", pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href] } : {}),
  });
  const mine: Thread = { worker, waiting: new Map() };
  const gone = (error: Error) => {
    forget(mine);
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
  threads.add(mine);
  return mine;
}

function forget(mine: Thread): void {
  clearTimeout(mine.idle);
  threads.delete(mine);
  for (const [taskId, home] of homes) if (home === mine) homes.delete(taskId);
}

/** 手上没活了：不为它拖住进程退出，过一阵没人再问就收掉。 */
function rest(mine: Thread): void {
  mine.worker.unref();
  clearTimeout(mine.idle);
  mine.idle = setTimeout(() => {
    forget(mine);
    void mine.worker.terminate();
  }, IDLE_MS);
  mine.idle.unref();
}

/** 正在算它的接着算它；不然找闲着的，先找上次那条。都忙着又不能再起，排到活最少的后面。 */
function pick(taskId: string): Thread {
  const home = homes.get(taskId);
  const all = [...threads];
  return all.find(({ waiting }) => [...waiting.values()].some((one) => one.taskId === taskId))
    ?? (home && !home.waiting.size ? home : undefined)
    ?? all.find(({ waiting }) => !waiting.size)
    ?? (all.length < MOST ? start() : all.reduce((least, one) => one.waiting.size < least.waiting.size ? one : least));
}

/** 答的是现成的应答正文；没有就是 null。 */
export function askProcess(scene: ProcessScene, question: ProcessQuestion): Promise<string | null> {
  const { taskId } = scene;
  const mine = pick(taskId);
  const moved = homes.get(taskId) !== mine;
  homes.set(taskId, mine);
  clearTimeout(mine.idle);
  mine.worker.ref();
  return new Promise((resolve, reject) => {
    const id = calls += 1;
    mine.waiting.set(id, { taskId, resolve, reject });
    mine.worker.postMessage({ id, scene: { ...scene, moved }, question } satisfies Call);
  });
}
