// `navi hub init`（docs/hub.md 10.3）：把实例定成多人、记下在哪干活和公网地址、建出管理员、发一条领取链接。
//
// 能不能这样改由 auth/workplace.ts 的判据说了算（2.4）；这里只管按顺序写。顺序是「先磁盘、再设置、模式最后、
// 再建人」，同首启向导（auth/routes.ts `/auth/setup`）：模式是提交点 —— 崩在它之前，库还是原来的模式，重跑
// 即可；崩在它之后，管理员还没能登录，判据把这一档当「补做」放行，重跑一遍把人补出来。
//
// 它直接写这份数据目录里的库，**服务必须停着**：实例模式和 workplace 在服务进程里有缓存、装配也是启动时
// 定的，跑着的服务会照旧按旧模式收写入。调用方（hub/cli-commands.ts）拿着离线维护锁调这里，判据和写入都在锁里。
import { join } from "node:path";
import type { Workplace } from "@navi/shared";
import { dirNameFromNameHint, suggestDirName, suggestGitEmail, userDirNameError } from "@navi/shared/multiuser";
import { writeSystemSetting } from "../app-settings.js";
import { db } from "../db/index.js";
import { projects } from "../db/schema.js";
import { SINGLE_ONLY, SINGLE_ONLY_REFUSAL } from "../local-only.js";
import { DATA_DIR } from "../paths.js";
import { ensureHomeDirUnder, hubBlocksMultiUser, instanceConfig, invalidateInstanceConfig, prepareRootDir, setInstanceMode } from "../auth/mode.js";
import { createUser, issueInvite, listUsers, loginableAdminCount, type UserRow } from "../auth/store.js";
import { workplaceTransitionRefusal } from "../auth/workplace.js";

export type HubInitOptions = {
  admin: string;
  workplace: Workplace;
  /** `https://navi.example.com`。Hub 必填：邀请链接、绑定签名里的主机名都从它来。 */
  publicUrl?: string;
  /** 只给 `server`：每人目录的父目录，缺省 `<数据目录>/users`。 */
  rootDir?: string;
  /** 只给 `server`：管理员的目录名，缺省按名字推（中文名推不出，要显式给）。 */
  dirName?: string;
};

export type HubInitResult = {
  /** fresh = 全新实例；resume = 上一次设置崩在半路，这次补完；from-multi = 空的多人实例改成 Hub。 */
  kind: "fresh" | "resume" | "from-multi";
  workplace: Workplace;
  admin: { id: string; name: string; created: boolean };
  /** 领取链接。管理员手上已经有密钥（从多人实例改过来、沿用原来的管理员）时为 null。 */
  inviteUrl: string | null;
};

export class HubInitError extends Error {}

/** 公网地址只收到 origin 为止：`https://navi.example.com`。 */
export function normalizePublicUrl(input: string): string {
  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    throw new HubInitError(`--public-url 不是合法的地址：${input}`);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new HubInitError("--public-url 只能是 https:// 或 http:// 开头");
  if ((url.pathname !== "/" && url.pathname !== "") || url.search || url.hash || url.username || url.password) {
    throw new HubInitError(`--public-url 只写到域名为止（例如 https://navi.example.com），不带路径和参数：${input}`);
  }
  return url.origin;
}

/** 邀请链接的前缀：有公网地址用它，没有就是本机端口（`--workplace server` 经 ssh -L 用的情况）。 */
export const linkBase = (publicUrl: string): string => publicUrl || `http://127.0.0.1:${process.env.PORT || "4317"}`;

export async function initInstance(options: HubInitOptions): Promise<HubInitResult> {
  const adminName = options.admin.trim();
  if (!adminName) throw new HubInitError("--admin 必填：管理员的名字");
  // 服务进程可能在这期间改过库；管理命令每次都从库里现读。
  invalidateInstanceConfig();
  const current = await instanceConfig();
  const loginableAdmins = await loginableAdminCount();
  const refusal = workplaceTransitionRefusal({
    mode: current.mode,
    workplace: current.workplace,
    projects: (await db.select({ id: projects.id }).from(projects)).length,
    loginableAdmins,
    singleOnlyRefusal: SINGLE_ONLY ? SINGLE_ONLY_REFUSAL : null,
  }, options.workplace);
  if (refusal) throw new HubInitError(refusal);
  // 绑着 Hub（或正在绑）的这台不能转多人（auth/mode.ts）。改成 Hub 那一条不走 setInstanceMode，这里先拦，也赶在建目录之前。
  if (current.mode !== "multi") {
    const hubBlocker = await hubBlocksMultiUser();
    if (hubBlocker) throw new HubInitError(hubBlocker);
  }
  const kind: HubInitResult["kind"] = current.mode === "" ? "fresh" : current.workplace !== options.workplace ? "from-multi" : "resume";

  const publicUrl = options.publicUrl ? normalizePublicUrl(options.publicUrl) : current.hubPublicUrl;
  if (options.workplace === "local" && !publicUrl) {
    throw new HubInitError("Hub 要带 --public-url（例如 https://navi.example.com）：邀请链接和本机绑定都认这个地址");
  }

  const existing = (await listUsers()).find((user) => user.name === adminName) ?? null;
  if (existing && existing.role !== "admin") throw new HubInitError(`已经有一个叫「${adminName}」的成员了，他不是管理员。换个名字，或者先在网页上把他设成管理员`);
  // 停用的管理员不沿用：有 key 不等于登录得进来（store.ts `canSignIn`），沿用了就是报成功、却没人进得来。
  if (existing?.status === "suspended") throw new HubInitError(`管理员「${adminName}」已被停用。要把他放回来用 navi hub reset-admin ${adminName}`);

  if (options.workplace === "local") {
    if (publicUrl !== current.hubPublicUrl) await writeSystemSetting("hubPublicUrl", publicUrl);
    await writeSystemSetting("workplace", "local");
    if (current.mode !== "multi") await writeSystemSetting("instanceMode", "multi");
    invalidateInstanceConfig();
  } else {
    // 在服务器上干活:目录先建出来(建不出来库里一个字都没动),再走首启向导那一条写模式的路。
    const rootDir = current.rootDir || prepareRootDirOrThrow(options.rootDir ?? join(DATA_DIR, "users"));
    const dirName = existing?.dirName || adminDirName(adminName, options.dirName);
    try {
      ensureHomeDirUnder(rootDir, dirName);
    } catch (error) {
      throw new HubInitError((error as Error).message);
    }
    if (publicUrl !== current.hubPublicUrl) await writeSystemSetting("hubPublicUrl", publicUrl);
    try {
      await setInstanceMode("multi", rootDir, current.mode === "multi" ? undefined : false);
    } catch (error) {
      throw new HubInitError((error as Error).message);
    }
  }

  const admin = existing ?? await createAdmin(adminName, options);
  const inviteUrl = admin.keyHash ? null : `${linkBase(publicUrl)}/claim/${await issueInvite(admin.id, null)}`;
  return { kind, workplace: options.workplace, admin: { id: admin.id, name: admin.name, created: !existing }, inviteUrl };
}

function prepareRootDirOrThrow(path: string): string {
  try {
    return prepareRootDir(path);
  } catch (error) {
    throw new HubInitError((error as Error).message);
  }
}

function adminDirName(name: string, given: string | undefined): string {
  const dirName = (given ?? "").trim() || suggestDirName(name);
  if (!dirName) throw new HubInitError(`${dirNameFromNameHint(name)}（用 --dir-name 给）`);
  const error = userDirNameError(dirName);
  if (error) throw new HubInitError(`目录名不合法：${error}`);
  return dirName;
}

async function createAdmin(name: string, options: HubInitOptions): Promise<UserRow> {
  if (options.workplace === "local") {
    // Hub 上没有他的目录、不替他提交(docs/hub.md 2.1)。
    return createUser({ name, role: "admin", dirName: "", gitName: "", gitEmail: "", createdBy: null });
  }
  const dirName = adminDirName(name, options.dirName);
  const admin = await createUser({ name, role: "admin", dirName, gitName: name, gitEmail: suggestGitEmail(name, dirName), createdBy: null });
  const { initUserCliEnv } = await import("../auth/user-cli.js");
  await initUserCliEnv(admin.id);
  return admin;
}
