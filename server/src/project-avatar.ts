import { eq } from "drizzle-orm";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { extname, join, relative } from "node:path";
import type { Hono } from "hono";
import type { ProjectRepoIcon } from "@navi/shared";
import { parseProjectAvatar, type ProjectAvatar } from "@navi/shared/project-avatar";
import { db } from "./db/index.js";
import { projects } from "./db/schema.js";
import { expandHome } from "./git.js";
import { UPLOADS_DIR } from "./paths.js";
import { canReadUpload } from "./uploads.js";
import { actorOf, authErrorResponse } from "./auth/context.js";
import { requireProjectAccess } from "./auth/visibility.js";
import type { Actor } from "./auth/context.js";

// 项目头像的服务端那一半：在仓库里找图标、把头像用到的图（仓库图标 / 上传的图）按项目权限发出去、写入前核对上传的图。
// 形状、默认值、校验在 shared/src/project-avatar.ts。
//
// 图走 /projects/:id/avatar-image 而不是 /uploads/:file：多人模式下附件只有上传的人读得到（uploads.ts canReadUpload），
// 而项目头像要给这个项目的每个成员看，判据是「看得到这个项目」。

const MIME: Record<string, string> = {
  ".svg": "image/svg+xml", ".png": "image/png", ".webp": "image/webp", ".ico": "image/x-icon",
  ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif",
};

// ── 在仓库里找图标 ──
// 根和它下面一层的目录都翻；再往下只进放图的目录（docs/logo、kb/static、web/public、mobile/assets/images 这种），
// 最深三层。跳过依赖、产物、数据、版本库目录，总共最多翻这么多个条目：项目目录可能是 /tmp 这种大目录，
// 列表接口每个项目都要找一遍，不能翻成一次全盘扫描。
const MAX_DIR_DEPTH = 3;
const MAX_ENTRIES = 4000;
const MAX_ICON_BYTES = 1024 * 1024;
const SKIP_DIRS = new Set([
  "node_modules", "dist", "build", "out", "target", "vendor", "coverage", "tmp", "temp", "data", "runs", "logs",
  "venv", "__pycache__", "Pods", "DerivedData", "bower_components", "site-packages",
]);
const ASSET_DIRS = new Set([
  "public", "static", "assets", "images", "img", "icons", "icon", "logo", "logos", "brand", "branding",
  "resources", "res", "media", "art", "app", "www",
]);
// 文件名（去扩展名）以这些词开头：icon、logo、favicon、app-icon、apple-touch-icon，后面可以跟 -512 / @2x / -dark 之类。
const ICON_NAME = /^(app-?icon|apple-touch-icon|icon|favicon|logo)([-_@.][\w.-]*)?$/i;
const NAME_RANK: Record<string, number> = { icon: 0, appicon: 0, "app-icon": 0, favicon: 1, "apple-touch-icon": 1, logo: 2 };
const EXT_RANK: Record<string, number> = { ".svg": 0, ".png": 1, ".webp": 2, ".ico": 3, ".jpg": 4, ".jpeg": 4 };

type Found = { abs: string; rel: string; rank: number[] };

function scan(root: string): Found | null {
  let best: Found | null = null;
  let budget = MAX_ENTRIES;
  let level = [root];
  for (let depth = 0; depth <= MAX_DIR_DEPTH && level.length && budget > 0; depth++) {
    const next: string[] = [];
    for (const dir of level) {
      let entries;
      try { entries = readdirSync(dir, { withFileTypes: true }); } catch { continue; }
      for (const entry of entries) {
        if (--budget < 0) break;
        if (entry.isDirectory()) {
          // 隐藏目录只进 .github（不少仓库把 logo 放那儿），.git、.worktrees、.venv 这些一概不进。
          if (SKIP_DIRS.has(entry.name) || (entry.name.startsWith(".") && entry.name !== ".github")) continue;
          if (depth >= 1 && !ASSET_DIRS.has(entry.name.toLowerCase())) continue;
          next.push(join(dir, entry.name));
          continue;
        }
        if (!entry.isFile()) continue;
        const ext = extname(entry.name).toLowerCase();
        const match = ICON_NAME.exec(entry.name.slice(0, entry.name.length - ext.length));
        if (!match || EXT_RANK[ext] === undefined) continue;
        const abs = join(dir, entry.name);
        // 名字最像图标的优先，没有后缀的（icon.svg）比带后缀的（icon-dark.svg）优先，矢量比位图优先，浅的比深的优先。
        const rank = [NAME_RANK[match[1]!.toLowerCase()] ?? 3, match[2] ? 1 : 0, EXT_RANK[ext]!, depth];
        if (best && !lessThan(rank, best.rank)) continue;
        try { if (statSync(abs).size > MAX_ICON_BYTES) continue; } catch { continue; }
        best = { abs, rel: relative(root, abs), rank };
      }
    }
    level = next;
  }
  return best;
}

function lessThan(a: number[], b: number[]): boolean {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i]! < b[i]!;
  return false;
}

// 列表接口每次都要给每个项目带上 repoIcon，找一次缓存一分钟：图标换了，最晚一分钟后跟上。
const CACHE_MS = 60_000;
const cache = new Map<string, { at: number; found: (Found & { version: string }) | null }>();

function locate(repoPath: string): (Found & { version: string }) | null {
  const root = expandHome(repoPath);
  const hit = cache.get(root);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.found;
  let found: (Found & { version: string }) | null = null;
  if (existsSync(root)) {
    const icon = scan(root);
    if (icon) {
      const stat = statSync(icon.abs);
      found = { ...icon, version: createHash("sha1").update(`${icon.rel}\0${stat.mtimeMs}\0${stat.size}`).digest("hex").slice(0, 12) };
    }
  }
  cache.set(root, { at: Date.now(), found });
  return found;
}

export function findRepoIcon(repoPath: string): ProjectRepoIcon | null {
  const found = locate(repoPath);
  return found ? { path: found.rel, version: found.version } : null;
}

export class ProjectAvatarError extends Error {}

/** PATCH /projects/:id 的 avatar：null = 回到默认；上传的图要真在、而且是这个人读得到的那一张。 */
export async function projectAvatarInput(actor: Actor, value: unknown): Promise<ProjectAvatar | null> {
  if (value === null) return null;
  const avatar = parseProjectAvatar(value);
  if (!avatar) throw new ProjectAvatarError("头像格式不对");
  if (avatar.kind === "upload" && (!existsSync(join(UPLOADS_DIR, avatar.file)) || !(await canReadUpload(actor, avatar.file)))) {
    throw new ProjectAvatarError("头像图片不存在（先 POST /uploads）");
  }
  return avatar;
}

export function mountProjectAvatarRoutes(api: Hono): void {
  // ?src=repo：仓库里找到的那张；?src=upload：头像设成上传的图时那一张。v= 是版本，只给缓存用。
  // SVG 是能带脚本的：<img> 里不会跑，但有人直接打开这个地址就会 —— 所以一律加 sandbox 的 CSP。
  api.get("/projects/:id/avatar-image", async (c) => {
    const pid = c.req.param("id");
    try { await requireProjectAccess(actorOf(c), pid); }
    catch (error) {
      const mapped = authErrorResponse(error);
      if (mapped) return c.json(mapped.body, mapped.status);
      throw error;
    }
    const row = (await db.select().from(projects).where(eq(projects.id, pid))).at(0);
    if (!row) return c.json({ error: "not found" }, 404);
    let file: string | null = null;
    if (c.req.query("src") === "upload") {
      const avatar = parseProjectAvatar(row.avatar);
      if (avatar?.kind === "upload") file = join(UPLOADS_DIR, avatar.file);
    } else {
      file = locate(row.repoPath)?.abs ?? null;
    }
    if (!file) return c.json({ error: "not found" }, 404);
    try {
      return c.body(await readFile(file), 200, {
        "content-type": MIME[extname(file).toLowerCase()] ?? "application/octet-stream",
        "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox",
        "x-content-type-options": "nosniff",
        "cache-control": "private, max-age=86400",
      });
    } catch {
      return c.json({ error: "not found" }, 404);
    }
  });
}
