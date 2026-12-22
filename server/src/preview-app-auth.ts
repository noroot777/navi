// 被预览的应用自己的 `Authorization` 能不能转给它。本机的预览代理（preview-proxy.ts）和 Hub 的预览域名
// （hub/preview-guard.ts）用同一份判据：两处各写一份，松的那一处就是漏的那一处。

/**
 * 浏览器**自己**会给请求盖上的那几种 `Authorization`：401 质询之后的 Basic/Digest，
 * 企业环境里的 Negotiate/NTLM，以及 `http://user:pass@host/` 这种 URL 带出来的。navi 挂在
 * 一道 Basic 认证的反代后面是常见部署，那串密码是**用户对 navi 这个入口**的凭证，转给被
 * 预览的应用等于把它交出去。代价是被预览的应用自己要用 Basic/Digest 时也走不通（设置页
 * 里如实写着，要用就直连）—— 这个方向上宁可错杀。
 */
const BROWSER_ATTACHED_AUTH = /^(?:basic|digest|negotiate|ntlm)\b/i;

/**
 * 应用自己的鉴权头能不能转发，判据是**这个请求是不是预览页自己发出来的**，光看 scheme
 * 不行。第 2 轮审查 P1 实测过一条真实的泄漏路径：拿 `Authorization: Bearer <navi 用户 key>`
 * 打 `/api/tasks/:id/preview/open/:svc`（`bearerActor` 本来就支持这种调用形态，
 * `preview-access.ts` 还专门为它记了 keyHash），302 是**同源**跳转，浏览器会把这个头原样
 * 带到 `/preview/…` 上 —— 只看 scheme 就等于把用户的长期 key 交给被预览的应用，它记一行
 * 访问日志就拿到了这个人的整个 navi 账号。
 *
 * 预览页在 opaque origin 里，它运行期发出的每个带鉴权头的请求都盖着 `Origin: null` +
 * `Sec-Fetch-Site: cross-site`（带 `Authorization` 的请求必然是 cors 模式，Origin 一定在）。
 * 上面那条泄漏链是 **navi 自己的页面**发的，盖的是 navi 的 Origin 和 `same-origin`；顶层导航
 * 两个头都没有；curl / 手机端更是一个都没有。这两个头是**浏览器**盖的、页面伪造不了，
 * 所以「两个都对上」才算「这是预览页运行期自己产生的凭证」。
 *
 * **`Sec-Fetch-Site` 缺席时只认 `Origin`。** 它只发给可信来源，明文 http + 局域网 IP 一个
 * 都收不到（同 `forwardedHeaders` 那段），要求它必须等于 `cross-site` 就等于在用户最常见的
 * 部署里**永远不转发** —— 用 `Authorization` 而不是 cookie 的被预览应用，在预览里一律登不上。
 * 放开这一档不动摇上面那条保证，因为拦住泄漏的一直是 `Origin: null` 那一半：navi 自己的页面
 * 盖的是 navi 的 Origin，顶层导航（302 把 key 带过来的那条路）压根没有 Origin，两种都不是
 * `null`。`null` 只有 opaque origin 的文档产生得出来，而那正是「预览页自己发的」。
 */
function sandboxOriginated(origin: string | undefined, site: string | undefined): boolean {
  return origin === "null" && (!site || site.toLowerCase() === "cross-site");
}

/** 要不要把这个 `Authorization` 转给被预览的应用。三样都取**浏览器发来的原样**，在改写 Origin 之前问。 */
export const forwardsAppAuth = (auth: string, origin: string | undefined, site: string | undefined): boolean =>
  sandboxOriginated(origin, site) && !BROWSER_ATTACHED_AUTH.test(auth.trim());
