// 出站的一次请求：连接从 outbound.ts 拿（代理、系统证书只有那一份），发完、收完正文。本机问 Hub（hub-local/hub-client.ts）和 Hub 问
// 推送中转（push/relay-client.ts）都走这里。
import http from "node:http";
import { hubConnection, HubNetError } from "./outbound.js";

const TIMEOUT_MS = 15_000;

/** 连接已经建好、正文还一个字没发的时候问一句：false 就断开，什么都不发（抛 OutboundWithheld）。 */
export type OutboundGate = () => Promise<boolean>;
export class OutboundWithheld extends Error {}

export type OutboundInit = {
  method: string; headers: Record<string, string>; body: string | Uint8Array; timeoutMs?: number; gate?: OutboundGate;
  /** 答复正文最多收多少字节，再多就掐断。 */
  maxReplyBytes?: number;
};

/** 连不上抛 HubNetError；答复头到了、正文半路断了回 `{ status, partial }`。不跟跳转。 */
export function sendOnce(url: string, init: OutboundInit): Promise<{ status: number; text: string } | { status: number; partial: Error }> {
  const target = new URL(url);
  const timeoutMs = init.timeoutMs ?? TIMEOUT_MS;
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: target.hostname,
      createConnection: hubConnection(url, { timeoutMs }),
      method: init.method,
      path: `${target.pathname}${target.search}`,
      headers: { host: target.host, "content-length": String(Buffer.byteLength(init.body)), ...init.headers },
    });
    const deadline = setTimeout(() => req.destroy(new HubNetError(`${timeoutMs / 1000} 秒没等到答复`, "ETIMEDOUT", null, "hub")), timeoutMs);
    let answered = false;
    req.on("response", (res) => {
      answered = true;
      const status = res.statusCode ?? 0;
      const chunks: Buffer[] = [];
      let size = 0;
      const broken = (partial: Error) => {
        clearTimeout(deadline);
        resolve({ status, partial });
      };
      res.on("data", (chunk: Buffer) => {
        chunks.push(chunk);
        size += chunk.length;
        if (size > (init.maxReplyBytes ?? Infinity)) res.destroy(new Error("答复太长"));
      });
      res.on("end", () => {
        clearTimeout(deadline);
        resolve({ status, text: Buffer.concat(chunks).toString("utf8") });
      });
      res.on("error", broken);
      res.on("aborted", () => broken(new Error("答复被中途掐断")));
    });
    req.on("error", (error) => {
      clearTimeout(deadline);
      if (answered) return;
      reject(error);
    });
    if (!init.gate) return void req.end(init.body);
    const { gate } = init;
    // 有了 socket 就是连好了（hubConnection 连上、握完手才给）。头和正文都在 end 那一下才出去。
    req.once("socket", () => {
      gate().then((wanted) => {
        if (req.destroyed) return;
        if (wanted) req.end(init.body);
        else req.destroy(new OutboundWithheld("要发的时候已经不该发了"));
      }).catch((error: Error) => req.destroy(error));
    });
  });
}
