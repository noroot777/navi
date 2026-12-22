// 客户端容器里共用的几件小事:登录拿 cookie、带 cookie 发请求、读 SSE。
export const HUB = process.env.HUB ?? "https://hub.test";
export const now = () => Date.now();

export async function login(key, base = HUB) {
  const r = await fetch(`${base}/_hub/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ key }) });
  if (!r.ok) throw new Error(`login ${r.status} ${await r.text()}`);
  return /navi_hub=[^;]+/.exec(r.headers.get("set-cookie"))[0];
}

export const get = (cookie, path, init = {}, base = HUB) =>
  fetch(`${base}${path}`, { ...init, headers: { ...(init.headers ?? {}), cookie } });

/** 打开一条 SSE,每收到一条 data 回调一次。返回 abort 函数。 */
export function sse(cookie, path, onData, onEnd, base = HUB) {
  const ac = new AbortController();
  (async () => {
    try {
      const r = await get(cookie, path, { signal: ac.signal }, base);
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const dec = new TextDecoder();
      let buf = "";
      for await (const chunk of r.body) {
        buf += dec.decode(chunk, { stream: true });
        let i;
        while ((i = buf.indexOf("\n\n")) >= 0) {
          const block = buf.slice(0, i);
          buf = buf.slice(i + 2);
          const data = block.split("\n").find((l) => l.startsWith("data: "));
          if (data) onData(JSON.parse(data.slice(6)));
        }
      }
      onEnd?.("eof");
    } catch (e) {
      if (!ac.signal.aborted) onEnd?.(e.cause?.code ?? e.message);
    }
  })();
  return () => ac.abort();
}
