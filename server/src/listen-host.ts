// 主端口听哪个地址（docs/hub.md 10.2）。
//
// `NAVI_LISTEN_HOST` **只决定监听地址**：设成 127.0.0.1 时别的机器连端口都连不上，但鉴权、
// 远程配对、访问密钥、多人这些一样不少 —— 典型用法是 Linux 服务器上让 nginx 在前面接公网。
// `NAVI_LOCAL_ONLY`（local-only.ts）是另一回事：它是「只给坐在这台机器前的人用」，听本机之外
// 还关掉远程配对和多人。两个都设时以 LOCAL_ONLY 为准，它本来就只听 127.0.0.1。
// 都没设就照旧听全部网卡。
import { clearEnv, readEnv } from "@navi/shared/env-names";
import { LOCAL_ONLY, LOCAL_ONLY_HOSTNAME } from "./local-only.js";

const raw = readEnv(process.env, "NAVI_LISTEN_HOST")?.trim() || "";
// 读完就从本进程环境里拿掉，理由同 local-only.ts：agent 起的验证用 server 不该悄悄继承它。
clearEnv(process.env, "NAVI_LISTEN_HOST");

// 只收这两个。Navi 自己回连自己的地址一律写死 127.0.0.1：给 CLI 子进程的模型中继
// （openai-converter/common.ts、anthropic-context-1m.ts）、MCP 登记（mcp-registry/）、agent 通道
// 回连（runtime-channel-daemon.ts）、交给预览服务的宿主 API（preview-start.ts）。监听 ::1、某张
// 网卡的地址或者解析结果看 DNS 的 localhost 时，这些全都连不上 —— 服务看着起来了，智能体一干活就断。
// 所以「只能是盖住 127.0.0.1 的地址」在这一处收死，回连那一侧不用各自再判断。
const LISTEN_HOSTS = ["127.0.0.1", "0.0.0.0"];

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
  if (LISTEN_HOSTS.includes(raw)) return raw;
  throw new Error(`NAVI_LISTEN_HOST=${raw} 不支持：只能是 ${LISTEN_HOSTS.join(" 或 ")}`
    + "（Navi 自己回连自己一律走 127.0.0.1，监听地址必须盖住它）");
}
