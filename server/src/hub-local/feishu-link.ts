// 绑定 Hub 后飞书深链默认改指 Hub（docs/hub.md 第 7 节，用户 2026-12-21 拍板）。飞书通道仍在本机，Hub 不碰飞书；
// 这里只改「卡片上的链接指向哪」（`im_meta.options.publicBaseUrl`）。
//
//  · 没填过：绑上就改成 Hub 的地址。
//  · 自己填过别的（Tailscale、局域网地址）：先问。设置页显示 `pending`，答「改」或「不改」之后才动。
//  · 已发出的卡片不失效：改了地址，飞书还允许改的卡片由通道按新地址重新渲染一遍（同 im/routes.ts 改深链那条
//    路）；改不了的老卡片仍指向原地址，原来那条访问路径还在就照常打得开，这里不碰它。
//  · 解绑不回改：卡片上已经是 Hub 的链接，改回去那些卡也只是指向另一个打不开的地址。要改在飞书设置里改。
import { readOptions, patchOptions } from "../im/meta.js";

async function setLink(hubUrl: string): Promise<{ error: string } | null> {
  const result = await patchOptions({ publicBaseUrl: hubUrl });
  if ("error" in result) return result;
  if (result.options.publicBaseUrl !== result.before.publicBaseUrl) {
    const { feishuRuntime } = await import("../im/channel.js");
    void feishuRuntime()?.reconciler.full().catch((error: unknown) => console.error("[navi] 飞书对账出错:", error));
  }
  return null;
}

/** 刚绑上 Hub：没填过就改，填过别的就记成「要问」。回 true = 要问。 */
export async function adoptHubFeishuLink(hubUrl: string): Promise<boolean> {
  const current = (await readOptions()).publicBaseUrl;
  if (current === hubUrl) return false;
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
