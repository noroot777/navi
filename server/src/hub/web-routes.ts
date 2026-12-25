// Hub 的产物仓库和 Hub 设置的接口（docs/hub.md 5.2、5.3、5.5）。
//
//  · `GET /api/hub/web-builds`：产物列表，带来源（管理员）。
//  · `POST /api/hub/web-builds`：本机设置里「上传界面」。**只认 `Authorization: Bearer <管理员个人
//    密钥>`**：不认 cookie 会话（那是浏览器会自动带的身份），不认隧道或机器签名（被人控制的本机不该能往
//    Hub 塞代码，5.5「为什么这样定」）。密钥在读包体之前就核对，不过就不收包体、不落盘。效果等同
//    `navi hub import-web --allow-unsigned`：走同一段导入代码，同样逐项核对、原子发布，只是没有签名这一项。
//  · `GET/PATCH /api/hub/settings`：官方产物的下载地址、预览域名（管理员）。
import type { Context, Hono } from "hono";
import type { HubWebImportResult } from "@navi/shared/hub";
import { findUserByKey } from "../auth/store.js";
import { releasePublicKey } from "./release-key.js";
import { signedIn } from "./routes.js";
import { HubSettingError, hubSettingsView, normalizeDownloadBase, setPreviewUrl, setWebDownloadBase } from "./settings.js";
import { WebStoreError, type WebStore } from "./web-store.js";

/** 上传包的上限，与 nginx 模板的 `client_max_body_size 64m` 一致。 */
const MAX_UPLOAD_BYTES = 64 * 1024 * 1024;

const ADMIN_ONLY = "只有 Hub 管理员能导入自己构建的界面";

async function readCapped(request: Request): Promise<Buffer | null> {
  if (Number(request.headers.get("content-length") ?? 0) > MAX_UPLOAD_BYTES) return null;
  if (!request.body) return Buffer.alloc(0);
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request.body as unknown as AsyncIterable<Uint8Array>) {
    size += chunk.length;
    if (size > MAX_UPLOAD_BYTES) return null;
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

export function requireAdmin(c: Context): Response | null {
  const me = signedIn(c);
  if (!me) return c.json({ error: "请先登录" }, 401);
  if (!me.admin) return c.json({ error: "只有 Hub 管理员能看和改这一项" }, 403);
  return null;
}

export function mountHubWebRoutes(api: Hono, store: WebStore): void {
  api.get("/hub/web-builds", (c) => requireAdmin(c) ?? c.json(store.list()));

  api.post("/hub/web-builds", async (c) => {
    const key = /^Bearer\s+(\S+)$/i.exec((c.req.header("authorization") ?? "").trim())?.[1];
    if (!key) return c.json({ error: `${ADMIN_ONLY}：请求要带管理员自己的个人密钥（Authorization: Bearer <密钥>）` }, 401);
    const user = await findUserByKey(key);
    if (!user || user.status === "suspended" || user.role !== "admin") return c.json({ error: ADMIN_ONLY }, 403);
    const body = await readCapped(c.req.raw);
    if (!body) return c.json({ error: `包超过 ${MAX_UPLOAD_BYTES / 1024 / 1024}MB，不收` }, 413);
    try {
      const outcome = await store.importBundle(body, { allowUnsigned: true, releasePublicKey: releasePublicKey(), source: "upload", by: user.name });
      const view = store.view(outcome.build);
      console.log(`[navi] Hub 收下了 ${user.name} 从本机设置传来的前端：${view.version}（${view.webHash.slice(0, 12)}，${view.files} 个文件，${view.bytes} 字节${outcome.already ? "，仓库里本来就有" : ""}）`);
      const result: HubWebImportResult = { build: view, already: outcome.already };
      return c.json(result);
    } catch (error) {
      if (error instanceof WebStoreError) return c.json({ error: error.message }, 400);
      throw error;
    }
  });

  api.get("/hub/settings", async (c) => requireAdmin(c) ?? c.json(await hubSettingsView()));

  api.patch("/hub/settings", async (c) => {
    const refused = requireAdmin(c);
    if (refused) return refused;
    const body = await c.req.json<{ webDownloadBase?: unknown; previewUrl?: unknown } | null>().catch(() => null);
    const { webDownloadBase, previewUrl } = body ?? {};
    const given = [webDownloadBase, previewUrl].filter((value) => value !== undefined);
    if (!given.length || given.some((value) => typeof value !== "string")) {
      return c.json({ error: "要给 webDownloadBase（空串 = 用缺省地址）或 previewUrl（空串 = 不提供预览）" }, 400);
    }
    try {
      // 两项一起给时先都验过再写，不留改了一半的设置。
      if (typeof webDownloadBase === "string") normalizeDownloadBase(webDownloadBase);
      if (typeof previewUrl === "string") await setPreviewUrl(previewUrl);
      if (typeof webDownloadBase === "string") await setWebDownloadBase(webDownloadBase);
    } catch (error) {
      if (error instanceof HubSettingError) return c.json({ error: error.message }, 400);
      throw error;
    }
    return c.json(await hubSettingsView());
  });
}
