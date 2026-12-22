// 绑定 Hub 后飞书深链默认改指 Hub（docs/hub.md 第 7 节，用户 2026-12-21 拍板）。飞书通道仍在本机，Hub 不碰飞书；
// 这里只改「卡片上的链接指向哪」（`im_meta.options.publicBaseUrl`）。
//
//  · 没填过：绑上就改成 Hub 的地址。
//  · 自己填过别的（Tailscale、局域网地址）：先问。设置页显示 `pending`，答「改」或「不改」之后才动。
//  · 已发出的卡片不失效：改了地址，飞书还允许改的卡片由通道按新地址重新渲染一遍（同 im/routes.ts 改深链那条
//    路）；改不了的老卡片仍指向原地址，原来那条访问路径还在就照常打得开，这里不碰它。
//  · 指向 Hub 的链接带上本机自己的编号（`withOwnMachine`，6.7）：一个账号名下可以有好几台本机，任务只在发卡的这台上。
//    编号拼链接时现算、不写进那条地址里：地址仍是用户看得懂的「Hub 的地址」，绑定前就填着 Hub 地址的也一样补得上。
//    编号由机器指纹来，重新绑定后不变，旧卡片照样指向这一台。
//  · 解绑不回改：卡片上已经是 Hub 的链接，改回去那些卡也只是指向另一个打不开的地址。要改在飞书设置里改。
import { hubMachineId, withHubMachine } from "@navi/shared/hub";
import { localIdentity } from "../handoff-identity.js";
import { readOptions, patchOptions } from "../im/meta.js";
import { lastHubUrlCached, normalizeHubUrl } from "./state.js";

/**
 * 卡片上的一条链接：深链地址（`base`）指的是 Hub 就补上本机编号，别的地址原样回。认的是最近一次绑的那台 Hub，
 * 解绑后也认：卡片上的链接解绑不回改，去掉编号反而会在 Hub 上打开同一账号名下的另一台。
 */
export function withOwnMachine(base: string, link: string): string {
  const hub = lastHubUrlCached();
  return hub && normalizeHubUrl(base) === hub ? withHubMachine(link, hubMachineId(localIdentity().fingerprint)) : link;
}

async function relinkCards(): Promise<void> {
  const { feishuRuntime } = await import("../im/channel.js");
  void feishuRuntime()?.reconciler.full().catch((error: unknown) => console.error("[navi] 飞书对账出错:", error));
}

async function setLink(hubUrl: string): Promise<{ error: string } | null> {
  const result = await patchOptions({ publicBaseUrl: hubUrl });
  if ("error" in result) return result;
  if (result.options.publicBaseUrl !== result.before.publicBaseUrl) await relinkCards();
  return null;
}

/** 刚绑上 Hub：没填过就改，填过别的就记成「要问」。回 true = 要问。 */
export async function adoptHubFeishuLink(hubUrl: string): Promise<boolean> {
  const current = (await readOptions()).publicBaseUrl;
  if (current === hubUrl) {
    // 绑定前就填着 Hub 的地址：地址没变，但链接从这一刻起要带本机编号，已发出的卡片也重新渲染一遍。
    await relinkCards();
    return false;
  }
  if (current) return true;
  // 选项坏着（im/meta.ts optionsError）时改不进去：留着问，用户在飞书设置里修好再答。
  return (await setLink(hubUrl)) !== null;
}

/** 用户答了那一问。 */
export async function answerFeishuLink(hubUrl: string, use: "hub" | "keep"): Promise<{ error: string } | null> {
  return use === "hub" ? setLink(hubUrl) : null;
}

export async function feishuLinkView(hubUrl: string, pending: boolean): Promise<{ current: string | null; hub: string; pending: boolean }> {
  const current = (await readOptions()).publicBaseUrl;
  return { current, hub: hubUrl, pending: pending && current !== hubUrl };
}
