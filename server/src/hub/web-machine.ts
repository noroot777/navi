// 打开页面时是哪一台电脑（docs/hub.md 6.7）。接口从不猜，页面可以有默认：名下好几台而网址没带编号，跳到这个
// 浏览器上次看的那台 —— 网址补上编号，之后刷新、复制、前进后退都认网址；没有上次就给选机器页。
//
// 「上次看的那台」是一个 cookie，只在打开页面、网址没带编号时读这一下。它不参与任何请求落到哪台的判定：几个
// 标签页各看各的机器，谁后打开就是谁写的，写串了也只影响下一次不带编号打开时的默认。
import type { Context } from "hono";
import { getCookie } from "hono/cookie";
import { hubMachineId, withHubMachine } from "@navi/shared/hub";
import { shortFingerprint } from "../handoff-identity.js";
import type { BindingRow } from "./bindings.js";
import { machineName } from "./machine-pick.js";
import { escapeHtml, messagePage } from "./message-page.js";
import type { TunnelRegistry } from "./tunnel-registry.js";

const LAST_MACHINE_COOKIE = "navi_hub_machine";
const YEAR_SECONDS = 365 * 24 * 3600;

/** 真正发出某一台的页面时记一笔。 */
export const rememberMachine = (binding: BindingRow): string =>
  `${LAST_MACHINE_COOKIE}=${hubMachineId(binding.fingerprint)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${YEAR_SECONDS}`;

/** 上次看的那台，还在名下才算。 */
export function lastMachine(c: Context, machines: BindingRow[]): BindingRow | null {
  const id = getCookie(c, LAST_MACHINE_COOKIE);
  return machines.find((row) => hubMachineId(row.fingerprint) === id) ?? null;
}

/** 这一页的站内地址。开头的斜杠收成一个：`//别的站` 拿去当跳转地址会跳出去。 */
function hereOf(c: Context): string {
  const url = new URL(c.req.url);
  return `/${url.pathname.replace(/^\/+/, "")}${url.search}`;
}

/** 同一个地址补上编号再来一次。 */
export const redirectToMachine = (c: Context, binding: BindingRow): Response =>
  new Response(null, { status: 302, headers: { location: withHubMachine(hereOf(c), hubMachineId(binding.fingerprint)), "cache-control": "no-store" } });

export const when = (iso: string): string => `<time datetime="${escapeHtml(iso)}">${escapeHtml(iso.slice(0, 16).replace("T", " "))} UTC</time>`;

/** 机器列表：名字、在线与否、上次在线。`href` 是点了去哪。重名的才多写一段短指纹，好认出是哪台。 */
function machineList(registry: TunnelRegistry, machines: BindingRow[], href: string): string {
  if (!machines.length) return "";
  const names = machines.map(machineName);
  const rows = machines.map((row, at) => {
    const twin = names.filter((name) => name === names[at]).length > 1;
    const state = registry.peek(row.userId, row.fingerprint) ? `<span class="on">在线</span>`
      : `<span>${row.lastSeenAt ? `上次在线 ${when(row.lastSeenAt)}` : "还没连上来过"}</span>`;
    const link = escapeHtml(withHubMachine(href, hubMachineId(row.fingerprint)));
    return `<li><a href="${link}">${escapeHtml(names[at]!)}${twin ? ` <small>${escapeHtml(shortFingerprint(row.fingerprint))}</small>` : ""}</a>${state}</li>`;
  });
  return `<ul>${rows.join("")}</ul>`;
}

/** 名下好几台、网址没说是哪台、也没有上次：选一台。原来的地址留着，只补编号。 */
export const choosePage = (c: Context, registry: TunnelRegistry, machines: BindingRow[]): Response =>
  messagePage({ title: "打开哪台电脑？", body: machineList(registry, machines, hereOf(c)), refreshSeconds: 10, status: 200 });

/** 网址里的编号不在名下。地址里的项目和任务是那一台的，换一台从首页开始。 */
export const unknownMachinePage = (registry: TunnelRegistry, machines: BindingRow[]): Response => messagePage({
  title: "这台电脑不在你的账号名下",
  body: `<p>可能已经解绑，或者链接是别人那台电脑的。</p>${machineList(registry, machines, "/")}`,
  status: 404,
});

/** 某一台打不开时，页面底下列出名下别的电脑。只有一台时什么都不加。 */
export const otherMachines = (registry: TunnelRegistry, machines: BindingRow[], current: BindingRow): string =>
  machineList(registry, machines.filter((row) => row.id !== current.id), "/");
