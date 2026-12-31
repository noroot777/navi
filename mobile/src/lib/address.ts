// 人填的（或者扫到的）地址变成能拿去试的网址。「100.92.1.2」「mac-mini」「navi.example.com」都收，不要求写
// http:// 和端口；二维码里那条（电脑上「远程访问 → 扫码添加」给的 `http://<地址>/?pair=<码>`）也从这里进。
//
// 没写 http 还是 https 的公网名字只试 https：key 要过公网。纯函数，scripts/test-connect.mjs 直接跑。

const DEFAULT_PORT = 4317;

const bare = (host: string): string => host.toLowerCase().replace(/^\[|\]$/g, "");

function ipv4(host: string): [number, number] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(bare(host));
  return m ? [Number(m[1]), Number(m[2])] : null;
}

export function isLoopbackHost(host: string): boolean {
  const h = bare(host);
  return h === "localhost" || h.endsWith(".localhost") || h === "::1" || ipv4(h)?.[0] === 127;
}

/** Tailscale 分的地址（100.64/10、fd7a:115c:a1e0::/48）和它的主机名。走 WireGuard，http 也不是明文。 */
export function isTailscaleHost(host: string): boolean {
  const ip = ipv4(host);
  return bare(host).endsWith(".ts.net") || bare(host).startsWith("fd7a:115c:a1e0:") || (ip !== null && ip[0] === 100 && ip[1] >= 64 && ip[1] <= 127);
}

/** 回环、私有网段、Tailscale、`.local`、不带点的机器名：这些地址上的 http 不出这张网。 */
export function isPrivateHost(host: string): boolean {
  if (isLoopbackHost(host) || isTailscaleHost(host)) return true;
  const h = bare(host);
  // IPv6 的内网段（fc00::/7）和链路本地（fe80::/10）。
  if (h.includes(":")) return /^(f[cd][0-9a-f]{2}|fe[89ab][0-9a-f]):/.test(h);
  const ip = ipv4(h);
  if (!ip) return h.endsWith(".local") || !h.includes(".");
  return ip[0] === 10 || (ip[0] === 192 && ip[1] === 168) || (ip[0] === 172 && ip[1] >= 16 && ip[1] <= 31);
}

export interface Address {
  /** 依次可试的网址（只有协议、主机和端口），至少一个。 */
  urls: string[];
  /** 二维码里那个一次性的码。 */
  pairCode: string | null;
}

/** 看不出是个地址时回 null。 */
export function readAddress(input: string): Address | null {
  // 中文键盘打出来的冒号、句号、斜杠。
  const text = input.trim().replace(/：/g, ":").replace(/[。．]/g, ".").replace(/／/g, "/");
  if (!text || /\s/.test(text)) return null;
  const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(text)?.[1]?.toLowerCase() ?? null;
  if (scheme && scheme !== "http" && scheme !== "https") return null;
  let url: URL;
  try {
    url = new URL(scheme ? text : `http://${text}`);
  } catch {
    return null;
  }
  const host = url.hostname;
  if (!host) return null;
  const at = (protocol: string, port: string | number = "") => `${protocol}://${host}${port ? `:${port}` : ""}`;
  const pairCode = url.searchParams.get("pair")?.trim() || null;
  // 写明了 80 也算写了端口：URL 会把 http 的默认端口抹掉，得回原文里找。
  const port = url.port || (url.protocol === "http:" && /^(?:[a-z][a-z0-9+.-]*:\/\/)?(?:[^/?#]*@)?(?:\[[^\]]*\]|[^/?#:]*):0*80(?:[/?#]|$)/i.test(text) ? "80" : "");
  if (scheme === "https" || pairCode || (scheme && port)) return { urls: [at(scheme ?? "http", port)], pairCode };
  if (scheme) return { urls: [at("http"), at("http", DEFAULT_PORT)], pairCode };
  if (!isPrivateHost(host)) return { urls: [at("https", port)], pairCode };
  if (port) return { urls: [at("http", port), at("https", port)], pairCode };
  // tailscale serve 发的是 https；没开它就是电脑上直接听着的那个端口。
  return { urls: host.endsWith(".ts.net") ? [at("https"), at("http", DEFAULT_PORT)] : [at("http", DEFAULT_PORT)], pairCode };
}

/** 给人看的那一段：主机名，端口不是默认的才带。 */
export function hostLabel(url: string): string {
  try {
    const { hostname, port } = new URL(url);
    return port && port !== String(DEFAULT_PORT) ? `${hostname}:${port}` : hostname;
  } catch {
    return url;
  }
}

/** 连不上时说什么：照这个地址是哪一种，给该查的那几样。 */
export function unreachableText(url: string): string {
  const label = hostLabel(url);
  let host = "";
  try { host = new URL(url).hostname; } catch { /* 存下的地址坏了：按公网那句说 */ }
  if (host && isLoopbackHost(host)) return `连不上 ${label}：在手机上它指的是手机自己，换成电脑的地址`;
  const desktop = "电脑上的 Navi 要开着，并打开了「设置 → 桌面应用 → 允许其他设备访问」";
  if (host && isTailscaleHost(host)) return `连不上 ${label}。手机和电脑上的 Tailscale 都要连着；${desktop}`;
  if (host && isPrivateHost(host)) return `连不上 ${label}。手机要和电脑在同一个网络里，并允许 Navi 访问本地网络；${desktop}`;
  return `连不上 ${label}。检查网址有没有写错、服务器是不是在运行`;
}
