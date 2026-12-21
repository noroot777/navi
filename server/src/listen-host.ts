// 主端口听哪个地址（docs/hub.md 10.2）。
//
// `NAVI_LISTEN_HOST` **只决定监听地址**：设成 127.0.0.1 时别的机器连端口都连不上，但鉴权、
// 远程配对、访问密钥、多人这些一样不少 —— 典型用法是 Linux 服务器上让 nginx 在前面接公网。
// `NAVI_LOCAL_ONLY`（local-only.ts）是另一回事：它是「只给坐在这台机器前的人用」，听本机之外
// 还关掉远程配对和多人。两个都设时以 LOCAL_ONLY 为准，它本来就只听 127.0.0.1。
// 都没设就照旧听全部网卡。
import { isIP } from "node:net";
import { clearEnv, readEnv } from "@navi/shared/env-names";
import { LOCAL_ONLY, LOCAL_ONLY_HOSTNAME } from "./local-only.js";

const raw = readEnv(process.env, "NAVI_LISTEN_HOST")?.trim() || "";
// 读完就从本进程环境里拿掉，理由同 local-only.ts：agent 起的验证用 server 不该悄悄继承它。
clearEnv(process.env, "NAVI_LISTEN_HOST");

/**
 * 交给 serve() 的 hostname；undefined = 全部网卡（Node 的缺省）。写错了就抛，由启动流程拒绝启动：
 * 悄悄退回全部网卡的话，本想只听本机的服务就这么暴露在公网上了。
 */
export function listenHostname(): string | undefined {
  if (LOCAL_ONLY) {
    if (raw && raw !== LOCAL_ONLY_HOSTNAME) {
      console.warn(`[navi] NAVI_LOCAL_ONLY 已开，只听 ${LOCAL_ONLY_HOSTNAME}；NAVI_LISTEN_HOST=${raw} 不生效`);
    }
    return LOCAL_ONLY_HOSTNAME;
  }
  if (!raw) return undefined;
  // 只收 IP 字面量和 localhost：写成别的主机名时，它解析到哪张网卡要看 DNS，跟「只决定听哪」对不上。
  if (raw === "localhost" || isIP(raw)) return raw;
  throw new Error(`NAVI_LISTEN_HOST=${raw} 不是 IP 地址：写成 127.0.0.1、::1、0.0.0.0 或某张网卡的地址`);
}
