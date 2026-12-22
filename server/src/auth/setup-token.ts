// 首次设置令牌（docs/hub.md 10.3）。只在 Linux 服务器版（server-edition.ts）上生效。
//
// 首启向导原来只认「本机直连」（remote-access.ts `isLocalDirectOrigin`）。可服务器上 Navi 只听回环、
// 公网经 nginx 进来，而 nginx 的缺省配置会把 Host 改写成上游地址、也不带 X-Forwarded-For —— 经它进来的
// 公网请求和本机直连长得一模一样。还没设置的那段时间里，公网上谁先到谁就是管理员。所以：
//
//  · 还没设置（模式为空）时，**除了本机直连并带着令牌的请求，一律拒绝** —— 页面、接口、预览全拒。
//  · `/auth/setup` 本身也要令牌，模式定了以后同样要：多人「在服务器上干活」的实例在管理员领密钥之前，
//    向导的「补做」那一档对匿名开着（auth/routes.ts `resuming`），没有这一道就是同一个洞。
//
// 令牌每次启动随机生成，只打进日志（`journalctl -u navi | grep setup-token`），设置成功一次就作废。
// 带法：请求头 `x-navi-setup-token`，或者浏览器打开 `/?setup=<令牌>`（经 ssh -L 转到自己电脑上）——
// 后者换成一个只活到关浏览器的 cookie，页面后续的请求自己带上。
import { randomBytes } from "node:crypto";
import type { Context, MiddlewareHandler } from "hono";
import { getCookie, setCookie } from "hono/cookie";
import { secretsEqual } from "../openai-converter/common.js";
import { isServerEdition } from "../server-edition.js";
import { instanceConfig, needsSetup } from "./mode.js";
import { isLocalDirect } from "./remote-access.js";

const SETUP_COOKIE = "navi_setup";
const SETUP_HEADER = "x-navi-setup-token";

// undefined = 还没生成；null = 已经用掉了。
let token: string | null | undefined;

function currentToken(): string | null {
  if (token === undefined) token = randomBytes(24).toString("base64url");
  return token;
}

/** 设置成功之后调：这把令牌到此为止，要再设置就得重启拿新的。 */
export function consumeSetupToken(): void {
  token = null;
}

const presented = (c: Context): string =>
  c.req.header(SETUP_HEADER) ?? c.req.query("setup") ?? getCookie(c, SETUP_COOKIE) ?? "";

/** 这次请求够格做首次设置吗。不是服务器版恒为 true（那边照旧只认本机直连，判据在路由里）。 */
export function setupProof(c: Context): boolean {
  if (!isServerEdition()) return true;
  const expected = currentToken();
  return !!expected && isLocalDirect(c) && secretsEqual(presented(c), expected);
}

export const SETUP_TOKEN_REFUSAL =
  "首次设置要在服务器本机上做：执行 navi hub init --admin <名字> --public-url https://<域名>。"
  + "要走网页向导，先 ssh -L 14317:127.0.0.1:<端口> 你的服务器，再在自己电脑的浏览器里打开服务日志里"
  + " setup-token 那一行给的地址（journalctl -u navi | grep setup-token）";

/** 还没设置时的总闸。挂在 main.ts 所有路由之前（含预览代理）。 */
export function setupGate(): MiddlewareHandler {
  return async (c, next) => {
    if (!isServerEdition() || (await instanceConfig()).mode !== "") return next();
    if (!setupProof(c)) {
      return new URL(c.req.url).pathname.startsWith("/api/")
        ? c.json({ error: `这台 Navi 还没设置。${SETUP_TOKEN_REFUSAL}`, needsHubInit: true }, 403)
        : c.text(`这台 Navi 还没设置。${SETUP_TOKEN_REFUSAL}`, 403);
    }
    // 从地址栏带进来的换成 cookie：页面加载的脚本、样式和接口请求不会带着 `?setup=`。
    if (c.req.query("setup") !== undefined) setCookie(c, SETUP_COOKIE, presented(c), { httpOnly: true, sameSite: "Strict", path: "/" });
    return next();
  };
}

/** 启动后打一行令牌。只在还用得上它的时候打：模式没定，或者多人实例还没有能登录的管理员。 */
export async function announceSetupToken(port: number): Promise<void> {
  if (!isServerEdition() || !(await needsSetup())) return;
  const value = currentToken();
  if (!value) return;
  const mode = (await instanceConfig()).mode;
  console.log(`[navi] setup-token: ${value}`);
  console.log(mode === ""
    ? `[navi] 还没设置：在这台机器上执行 navi hub init --admin <名字> --public-url https://<域名>；`
      + `或 ssh -L 14317:127.0.0.1:${port} 到这台机器后，在自己电脑上打开 http://localhost:14317/?setup=${value}`
    : `[navi] 管理员还没领密钥：在这台机器上执行 navi hub reset-admin 拿一条新的领取链接`);
}
