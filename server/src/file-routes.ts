import type { Context, Hono } from "hono";
import { splitDelivered } from "@navi/shared/delivered-path";
import { getConnInfo } from "@hono/node-server/conninfo";
import { stat } from "node:fs/promises";
import { Readable } from "node:stream";
import {
  listDirectory,
  locateEntries,
  openRawStream,
  readFileContent,
  resolveTarget,
  taskFileRoot,
  type WorkspaceRoot,
} from "./file-browser.js";
import { deleteEntry, readEntryOverview, type DeleteMode } from "./file-delete.js";
import { trashCapability, TrashUnavailableError } from "./file-trash.js";
import { openWithApp, probeOpeners, revealInFileManager } from "./openers/index.js";
import { openInIde, probeIdes } from "./openers/ide.js";
import { searchFileContents } from "./file-content-search.js";
import { forgetFileListing, listWorkspaceDir, searchWorkspaceFiles } from "./file-search.js";
import { readFileGitStatus } from "./file-git-status.js";
import { readTaskArtifacts, watchReplyFiles } from "./task-artifacts.js";
import { isTrustedLocalOpenRemote, resolveOpenableLocalPath } from "./local-open-routes.js";
import { actorOf } from "./auth/context.js";
import { savedLinks } from "./deliverable-copy.js";
import { deliveredAt } from "./task-deliverables.js";
import { watchTaskWrites } from "./task-writes.js";
import { pageMachineOf, pagePreviewNotice, taskPageUrlFor } from "./task-page.js";
import { IS_PREVIEW_INSTANCE, previewRefusal } from "./preview-instance.js";
import { withRepoLock } from "./repo-lock.js";
import { inertContentHeaders } from "./inert-content.js";
import {
  claimWorkspaceWrite,
  resolveWorkspaceContext,
  workspaceBusyLabel,
  workspaceReadOnlyReason,
} from "./workspace-write-gate.js";

// 任务文件浏览。绝大部分是只读视角 + 几个「交给本机去做」的动作（在文件夹中显示、
// 用某个应用打开、用某个 IDE 打开、拿原始字节预览），它们一个都不写工作区。
//
// **唯一写工作区的是删除**（`DELETE /tasks/:id/file`）。它把两套东西叠在一起：
//   • 「能不能动这个目录」的门禁与 scm 写操作完全同源——`workspace-write-gate.ts`
//     （归档冻结、回落主仓只读、目录上有任务在飞要 force、锁内原子占位），外加预览实例
//     一律拒；
//   • 「这个东西本身能不能删」的三条硬拒在 `file-delete.ts`（根目录、`.git`、越界）。
// 删除还要排进 `withRepoLock`：删文件不是 git 操作，但它改的是同一个工作区，跟正在跑的
// 验收合并、discard 撞上就是互相拆台。

const MAX_LOCATE_PATHS = 200;

function statusOf(error: unknown): number {
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status === "number" ? status : 500;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function publicRoot(root: WorkspaceRoot) {
  return { path: root.path, branch: root.branch, gitRepo: root.gitRepo, source: root.source };
}

/** 请求从哪来；不是经 node 服务端进来的（进程内直接调）就问不出来，按不可信算。 */
function remoteAddressOf(c: Parameters<typeof getConnInfo>[0]): string | undefined {
  try {
    return getConnInfo(c).remote.address;
  } catch {
    return undefined;
  }
}

/** 看页面的人就在这台电脑前（或同一个 Tailscale 网里），「用本机程序打开」对他才有意义；经 Hub 来的不是。 */
const opensLocally = (c: Context) => actorOf(c).kind !== "hub" && isTrustedLocalOpenRemote(remoteAddressOf(c));

type LocatedEntry = { path: string; kind: "file" | "dir"; local?: true };
/** 本机绝对路径（含 `~/`）的样子；相对路径只在工作区里认。 */
const LOCAL_SHAPE = /^(?:~[\\/]|\/|[A-Za-z]:[\\/])/;

export function mountFileRoutes(api: Hono) {
  // 「任务写过哪些位置」从这一刻开始记（task-writes.ts）。挂在这里而不是 index.ts：隔离测试装了文件
  // 接口就一定有这份记录。
  watchTaskWrites();
  watchReplyFiles();
  /** 解析任务根目录；解析不出来时由调用方把 404 交出去。 */
  const rootFor = async (taskId: string) => taskFileRoot(taskId);
  /**
   * 单个文件的那几条走这里：成品有自己的地址，去它那一份所在的目录找（`base` 是地址里要接回去的那一段）；
   * 别的在任务根目录里找。
   */
  const fileFor = async (taskId: string, path: string) => {
    const delivered = await deliveredAt(taskId, path);
    if (delivered) return { root: delivered.root, path: delivered.rest, base: delivered.base, kept: delivered.kept };
    const root = await rootFor(taskId);
    if (!root) throw Object.assign(new Error("这个任务还没有可浏览的工作目录"), { status: 404 });
    return { root, path, base: "", kept: false };
  };

  api.get("/tasks/:id/files", async (c) => {
    const root = await rootFor(c.req.param("id"));
    if (!root) return c.json({ error: "这个任务还没有可浏览的工作目录" }, 404);
    try {
      const path = c.req.query("path") ?? "";
      const [listing, git] = await Promise.all([
        listDirectory(root, path),
        path === "" && root.gitRepo ? readFileGitStatus(root.path) : null,
      ]);
      return c.json({ root: publicRoot(root), ...listing, git });
    } catch (error) {
      return c.json({ error: messageOf(error) }, statusOf(error) as 400);
    }
  });

  api.get("/tasks/:id/file", async (c) => {
    const taskId = c.req.param("id");
    try {
      const { root, path, base, kept } = await fileFor(taskId, c.req.query("path") ?? "");
      const file = await readFileContent(root, path);
      // 网页的预览地址由服务端随内容一起发：它带着一段预览令牌，前端猜不出也不该自己拼
      // （令牌是挡住第三方站点的那一道，见 task-page.ts 顶部）。`pageNotice` 是同一趟里
      // 把「这份网页在沙箱里跑不全」说清楚——沙箱不发脚本 ACAO，模块脚本跑不起来。
      const pageUrl = taskPageUrlFor(taskId, base + file.path, pageMachineOf(c.req.raw));
      const pageNotice = pageUrl && file.text !== null
        ? await pagePreviewNotice(root.path, file.path, file.text)
        : null;
      // 另存的文档里写到的本机文件，只认存的时候一起存下的那几个（deliverable-copy.ts）。
      const saved = kept ? await savedLinks(root.path, file.path) : null;
      const addressed = (table: Record<string, string>) => Object.fromEntries(Object.entries(table).map(([written, rel]) => [written, base + rel]));
      const links = saved ? { href: addressed(saved.href), code: addressed(saved.code) } : undefined;
      return c.json({ root: publicRoot(root), file: { ...file, path: base + file.path, links }, pageUrl, pageNotice });
    } catch (error) {
      return c.json({ error: messageOf(error) }, statusOf(error) as 400);
    }
  });

  api.get("/tasks/:id/file/raw", async (c) => {
    // `workspaceOnly` 的意思是「只认这个任务**自己**那个目录」，由对话正文里的图片那一档
    // 带上来（web/src/task-detail/turnImages.ts）。必要性在于 taskFileRoot 的最后一档会退
    // 到项目主仓：那时 `output/shot.png` 会解到主仓里**另一个任务留下的同名文件**上，于是
    // 正文里画出一张完全不相干的图 —— 比不画坏得多（审查第 1 轮 F1 的同一类错）。
    // 浏览文件树那几条照旧要这一档（它据 source === "repo" 说明「工作目录还没建出来」）。
    try {
      const { root, path } = await fileFor(c.req.param("id"), c.req.query("path") ?? "");
      if (c.req.query("workspaceOnly") && root.source === "repo") {
        return c.json({ error: "这个任务自己的工作目录已经不在了" }, 404);
      }
      const download = c.req.query("download") === "1";
      const raw = await openRawStream(root, path, c.req.header("range"), download);
      return new Response(Readable.toWeb(raw.stream) as ReadableStream, {
        // 206 那一档是音视频能拖进度条的前提（Safari 不给 206 干脆不播）。
        status: raw.range ? 206 : 200,
        headers: {
          "content-type": raw.mime,
          // 工作区里的 SVG 是 agent 写的:直接开这个地址也不能以 navi 的源跑脚本(见 inert-content.ts)。
          ...inertContentHeaders(raw.mime),
          "content-length": String(raw.size),
          "accept-ranges": "bytes",
          ...(raw.range ? { "content-range": `bytes ${raw.range.start}-${raw.range.end}/${raw.total}` } : {}),
          // 预览一律 inline；用户点了「下载」才带 `download=1`。
          "content-disposition": `${download ? "attachment" : "inline"}; filename*=UTF-8''${encodeURIComponent(raw.name)}`,
          "cache-control": "no-store",
        },
      });
    } catch (error) {
      return c.json({ error: messageOf(error) }, statusOf(error) as 400);
    }
  });

  /** 「这个任务交出来的成品」（task-artifacts.ts）。不管工作目录还在不在：成品自己记着在哪。 */
  api.get("/tasks/:id/artifacts", async (c) => {
    try {
      return c.json({ artifacts: await readTaskArtifacts(c.req.param("id")) });
    } catch (error) {
      return c.json({ error: messageOf(error) }, statusOf(error) as 400);
    }
  });

  api.get("/tasks/:id/file/openers", async (c) => {
    try {
      const at = await fileFor(c.req.param("id"), c.req.query("path") ?? "");
      const target = await resolveTarget(at.root, at.path);
      return c.json(await probeOpeners(target.absPath, c.req.query("refresh") === "1"));
    } catch (error) {
      return c.json({ error: messageOf(error) }, statusOf(error) as 400);
    }
  });

  // 对话框里敲 `@` 时的候选来源：只读、只回相对路径，不碰工作区。
  // 没有工作目录（任务还没跑过、项目也不是仓库）时回空表而不是 404 —— 输入框据此
  // 静默不弹菜单就好，弹一条红字说「没有工作目录」是在打断一次普通的打字。
  api.get("/tasks/:id/file-search", async (c) => {
    const root = await rootFor(c.req.param("id"));
    if (!root) return c.json({ root: null, mode: "dir", hits: [], truncated: false, more: false });
    try {
      // `dir` = 树里展开某一层；`q` = 全局搜。两条同源（共用枚举缓存），只是取法不同。
      const dir = c.req.query("dir");
      // 用户点了刷新：要的就是此刻磁盘上的样子，不能再给几秒前那份。
      if (c.req.query("refresh") === "1") forgetFileListing(root.path);
      const found = dir === undefined
        ? await searchWorkspaceFiles(root.path, {
          gitRepo: root.gitRepo,
          query: c.req.query("q") ?? "",
          limit: Number(c.req.query("limit")) || undefined,
          includeIgnored: c.req.query("ignored") !== "0",
        })
        : await listWorkspaceDir(root.path, {
          gitRepo: root.gitRepo,
          dir,
          limit: Number(c.req.query("limit")) || undefined,
        });
      return c.json({ root: publicRoot(root), ...found });
    } catch (error) {
      return c.json({ error: messageOf(error) }, statusOf(error) as 400);
    }
  });

  // 文件面板里搜内容。边打边搜，所以对方一走（又敲了一个字）就停。
  api.get("/tasks/:id/file-content-search", async (c) => {
    const root = await rootFor(c.req.param("id"));
    if (!root) return c.json({ files: [], truncated: false });
    try {
      return c.json(await searchFileContents(root.path, {
        gitRepo: root.gitRepo,
        query: c.req.query("q") ?? "",
        includeIgnored: c.req.query("ignored") === "1",
        signal: c.req.raw.signal,
      }));
    } catch (error) {
      return c.json({ error: messageOf(error) }, statusOf(error) as 400);
    }
  });

  // 会话正文里提到的那些路径，哪些是工作区里真有的文件 / 目录（见 locateEntries）。一次
  // 问一批：一条长会话里能有上百处，逐条问就是上百个请求。
  api.post("/tasks/:id/file/locate", async (c) => {
    const body = await c.req.json().catch(() => ({})) as { paths?: unknown };
    const paths = Array.isArray(body.paths)
      ? [...new Set(body.paths.filter((path): path is string => typeof path === "string" && path.length > 0 && path.length <= 1024))]
      : [];
    if (paths.length > MAX_LOCATE_PATHS) return c.json({ error: `一次最多问 ${MAX_LOCATE_PATHS} 条路径` }, 400);
    const taskId = c.req.param("id");
    const root = await rootFor(taskId);
    const inside = paths.filter((path) => !splitDelivered(path));
    const entries: Record<string, LocatedEntry | null> = root
      ? await locateEntries(root, inside)
      : Object.fromEntries(inside.map((path) => [path, null]));
    // 成品文档里引用的：只在它那一份里找。文件夹不给，那一份没有可摊开的目录树。
    await Promise.all(paths.filter((path) => splitDelivered(path)).map(async (path) => {
      const at = await deliveredAt(taskId, path).catch(() => null);
      const entry = at && (await locateEntries(at.root, [at.rest]))[at.rest];
      entries[path] = entry?.kind === "file" ? { path: at!.base + entry.path, kind: "file" } : null;
    }));
    // 工作区外的本机路径（成片常落在 `~/Movies`、素材库）：`/open-local` 打得开的，标成 local，
    // 点下去交给本机程序。打不开的人（不在本机 / Tailscale、经 Hub 来的）不给，给了也只是一个点了报 403 的链接。
    if (opensLocally(c)) {
      await Promise.all(paths.map(async (path) => {
        if (entries[path] || !LOCAL_SHAPE.test(path)) return;
        const abs = await resolveOpenableLocalPath(path);
        const info = abs ? await stat(abs).catch(() => null) : null;
        if (abs && info) entries[path] = { path: abs, kind: info.isDirectory() ? "dir" : "file", local: true };
      }));
    }
    return c.json({ entries });
  });

  api.post("/tasks/:id/file/reveal", async (c) => {
    try {
      const body = await c.req.json().catch(() => ({})) as { path?: string };
      const at = await fileFor(c.req.param("id"), body.path ?? "");
      const target = await resolveTarget(at.root, at.path);
      await revealInFileManager(target.absPath);
      return c.json({ ok: true, absPath: target.absPath });
    } catch (error) {
      return c.json({ error: messageOf(error) }, statusOf(error) as 400);
    }
  });

  /**
   * 「本机装了哪些编程 IDE」。跟 `/file/openers` 分成两条,因为问的不是同一件事:那条问
   * 「系统认为谁能打开这种文件」,对一个**文件夹**问出来的是访达和解压工具;IDE 是人定义
   * 的类别,只能按清单去本机找(见 openers/ide-catalog.ts)。
   *
   * 不挂在任务下面:探测结果跟任务无关,整台机器一份。
   */
  api.get("/ides", async (c) => {
    try {
      return c.json(await probeIdes(c.req.query("refresh") === "1"));
    } catch (error) {
      return c.json({ error: messageOf(error) }, statusOf(error) as 400);
    }
  });

  // 用某个 IDE 打开工作目录里的一个文件夹(`path` 为空就是工作目录本身)。`ideId` 只接受
  // 清单里的 id,具体拉起哪条可执行文件由服务端自己查——不让调用方给路径。
  api.post("/tasks/:id/file/open-in-ide", async (c) => {
    const root = await rootFor(c.req.param("id"));
    if (!root) return c.json({ error: "这个任务还没有可浏览的工作目录" }, 404);
    try {
      const body = await c.req.json().catch(() => ({})) as { path?: string; ideId?: string };
      const target = await resolveTarget(root, body.path ?? "");
      // `status` 不是装饰:`opened` 是启动器给了 0 退出码,`launching` 只是「盯完窗口它
      // 还活着」。页面不许把后者说成「已打开」(第 2 轮审查 F2)。
      const { name, status } = await openInIde((body.ideId ?? "").trim(), target.absPath);
      return c.json({ ok: true, absPath: target.absPath, name, status });
    } catch (error) {
      return c.json({ error: messageOf(error) }, statusOf(error) as 400);
    }
  });

  api.post("/tasks/:id/file/open", async (c) => {
    try {
      const body = await c.req.json().catch(() => ({})) as { path?: string; appId?: string | null };
      const at = await fileFor(c.req.param("id"), body.path ?? "");
      const target = await resolveTarget(at.root, at.path);
      await openWithApp(target.absPath, body.appId?.trim() || null);
      return c.json({ ok: true, absPath: target.absPath });
    } catch (error) {
      return c.json({ error: messageOf(error) }, statusOf(error) as 400);
    }
  });

  /**
   * 「这是什么、有多大、git 怎么看它、现在能不能删」。
   *
   * 中间栏的文件夹详情页和删除确认框读的是同一份——确认框要说的话正是详情页要展示的
   * 东西，分两个接口必然对不上。只读，所以不带写门禁，但把门禁的**结论**（只读理由、
   * 目录上有没有任务在飞、这台机器有没有废纸篓）一起给出去：按钮是禁是亮、点下去会弹
   * 哪一档确认，页面得在点之前就知道。
   */
  api.get("/tasks/:id/file/overview", async (c) => {
    const context = await resolveWorkspaceContext(c.req.param("id"));
    if ("error" in context) return c.json({ error: context.error }, context.status);
    try {
      const [overview, readOnly, trash] = await Promise.all([
        readEntryOverview(context.root, c.req.query("path") ?? ""),
        workspaceReadOnlyReason(context.task, context.root),
        trashCapability(),
      ]);
      return c.json({
        root: publicRoot(context.root),
        ...overview,
        trash,
        readOnly: IS_PREVIEW_INSTANCE ? previewRefusal("改任务的工作区") : readOnly,
        busy: context.busy
          ? { running: true, reason: workspaceBusyLabel(context.task.id, context.busy) }
          : { running: false, reason: null },
      });
    } catch (error) {
      return c.json({ error: messageOf(error) }, statusOf(error) as 400);
    }
  });

  /**
   * 删一个文件 / 一整个文件夹。默认移到系统废纸篓，`mode: "permanent"` 才真删。
   *
   * 门禁顺序跟 scm 写操作一模一样：预览实例 → 只读（force 不解）→ 在飞（要 force）→
   * 仓库锁 → 锁内原子占位 → 动手。
   */
  api.delete("/tasks/:id/file", async (c) => {
    if (IS_PREVIEW_INSTANCE) return c.json({ error: previewRefusal("删任务工作区里的文件") }, 403);
    const taskId = c.req.param("id");
    const context = await resolveWorkspaceContext(taskId);
    if ("error" in context) return c.json({ error: context.error }, context.status);
    const body = await c.req.json().catch(() => ({})) as { path?: string; mode?: string; force?: boolean };
    const mode: DeleteMode = body.mode === "permanent" ? "permanent" : "trash";
    const forced = body.force === true;

    const readOnly = await workspaceReadOnlyReason(context.task, context.root);
    if (readOnly) return c.json({ error: readOnly, readOnly }, 409);
    if (context.busy && !forced) {
      return c.json({
        error: `${workspaceBusyLabel(taskId, context.busy)}，agent 此刻可能正在写这个工作目录；`
          + "删掉的可能是它刚写出来、还没提交的东西。确认要继续请带 force",
        needsForce: true,
      }, 409);
    }

    try {
      return c.json(await withRepoLock(context.root.repo, async () => {
        const release = await claimWorkspaceWrite({
          taskId,
          context,
          forced,
          busyError: (who) => Object.assign(new Error(`${who}，删除已取消`), { status: 409, needsForce: true }),
          archivedError: (message) => Object.assign(new Error(message), { status: 409 }),
          missingError: () => Object.assign(new Error("这个任务已经不在了"), { status: 404 }),
        });
        try {
          return await deleteEntry(context.root, body.path ?? "", mode);
        } finally {
          forgetFileListing(context.root.path);
          release?.();
        }
      }));
    } catch (error) {
      // 废纸篓不可用是**要用户再决定一次**，不是失败：前端据此提供「永久删除」那一档。
      // 绝不在这里自动降级——用户点的是「移到废纸篓」。
      if (error instanceof TrashUnavailableError) {
        return c.json({ error: error.message, trashFailed: true }, 409);
      }
      const needsForce = (error as { needsForce?: unknown } | null)?.needsForce === true;
      return c.json({ error: messageOf(error), ...(needsForce ? { needsForce } : {}) }, statusOf(error) as 400);
    }
  });
}
