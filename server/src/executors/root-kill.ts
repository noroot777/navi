// **对根下刀**:停止和收尾的每一刀(首刀、补刀)都走这里。
//
// POSIX 上授权和发信号在同一个同步段里,原样不动。Windows 上「核过是它」和「按号终止」之间隔着别的进程
// 的起落,号可以在这中间换主人,所以那边不拿一份读数去授权 `taskkill`,而是把**根的代次**交给
// process-kill-win.ts,由它在同一个句柄上核完再动手。
//
// **那条路靠 PowerShell,它坏了也得停得掉整棵树**(系统限制跑脚本、起不来、卡住)。自己 spawn 的那种
// 有另一份保证可用:Node 一直握着它的句柄,而且只在事件循环上才会关 —— 所以确认它还没退之后,**同步**跑
// `taskkill /T`,跑完之前这个号换不了主人。代价是这期间服务停着(最多 2 秒),只在这种时候付。接回来的手里
// 没有句柄,这时一刀不发,责任照旧落账。
//
// **整棵收没收完,从动手那一刻起就算没收完,只有明确答复才销账**(`endTree` / `treeFault`)。根退了只说明
// 根退了;没收到答复也不等于没动过手 —— 脚本是先结束根、再结束底下的,断在中间时根已经没了,底下的还在跑。
// 两个停止入口(手里有句柄的 `killRoot`、重启后按号的 `killByPid`)记同一本账,收尾读它,读之前先等在途的
// 那几刀落地(脚本有 10 秒时限,等得到头)。
import { execFileSync } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { IS_WINDOWS, killTree } from "../platform.js";
import type { ProcessMember } from "../process-generation.js";
import { fileTimeOf, killTreeOfGeneration, type KillVerdict } from "../process-kill-win.js";
import { childKillAuthorized, childStillOurs, ownProcessOf } from "./child-identity.js";
import { rootGeneration } from "./root-life.js";

/** 正常不到 1 秒。超过这么久还没答,就当 PowerShell 用不了。 */
const HANDLE_KILL_MS = 3_000;

/** 进清理结论和日志的说法。 */
export const TREE_NOT_WHOLE = "它名下的子进程没有确认全部结束";

type TreeBook = {
  /** 发出去了、还没答复。 */
  open: Set<Promise<KillVerdict | null>>;
  /** 有一刀断了没答复。之后有一刀从活着的根收完整棵就能销:根最先结束,根还在 ⇒ 断的那刀没动过手。 */
  lost: boolean;
  /** 有一刀明确答了没收全。销不掉。 */
  torn: boolean;
};

// 合成句柄与真进程算同一个,所以按真的那份记。
const books = new WeakMap<ChildProcess, TreeBook>();

function bookOf(child: ChildProcess): TreeBook {
  const key = ownProcessOf(child) ?? child;
  let book = books.get(key);
  if (!book) books.set(key, book = { open: new Set(), lost: false, torn: false });
  return book;
}

function wholeTreeEnded(book: TreeBook): void {
  book.open.clear();
  book.lost = false;
}

/** 核过代次、结束整棵树,并把这一刀记在 `child` 名下。代次认不出时不发,答 `null`、也不记账。 */
export async function endTree(child: ChildProcess | undefined, root: ProcessMember): Promise<KillVerdict | null> {
  if (fileTimeOf(root.gen) === null) return null;
  const shot = killTreeOfGeneration(root);
  if (!child) return await shot;
  const book = bookOf(child);
  book.open.add(shot);
  const verdict = await shot;
  const owed = book.open.delete(shot);
  if (verdict === "hit") wholeTreeEnded(book);
  else if (verdict === "partial") book.torn = true;
  else if (verdict === null && owed) book.lost = true;
  return verdict;
}

/** 等在途的都落地,再答「整棵收完了没有」。`null` = 没有欠着的(含从没动过手)。 */
export async function treeFault(child: ChildProcess): Promise<string | null> {
  const book = bookOf(child);
  while (book.open.size) await Promise.all(book.open);
  return book.lost || book.torn ? TREE_NOT_WHOLE : null;
}

/**
 * 返回「这个根还要不要盯着看它退」。`false` = 一刀没发、也不该发:号上已经不是它,或者证不出是它。
 * 发了却没打中(不让碰、PowerShell 没答出来)仍答 `true`,由调用方那次复查如实说它还在。
 *
 * POSIX 上在返回之前信号就已经发出去了(没有 `await`),不等它也行。
 */
export async function killRoot(child: ChildProcess, sig: NodeJS.Signals): Promise<boolean> {
  const pid = child.pid;
  if (!pid) return false;
  if (!IS_WINDOWS) {
    if (!childKillAuthorized(child)) return false;
    killTree(pid, sig);
    return true;
  }
  const own = ownProcessOf(child);
  const asked = shootOnHandle(child, pid);
  const verdict = own ? await within(asked, HANDLE_KILL_MS) : await asked;
  if (verdict === "foreign" || verdict === "changed") return false;
  // 这里问根还在不在,只为决定裸号还敢不敢用;它不在了,欠着的那一笔照样在账上。
  if (verdict === null && own && childStillOurs(own)) {
    if (taskkillWhileHeld(pid)) wholeTreeEnded(bookOf(child));
    else {
      bookOf(child).torn = true;
      try { own.kill("SIGKILL"); } catch { /* 已经退了 */ }
    }
  }
  return true;
}

async function shootOnHandle(child: ChildProcess, pid: number): Promise<KillVerdict | "foreign" | null> {
  const { gen, ours } = await rootGeneration(child);
  if (!ours) return "foreign";
  return gen ? await endTree(child, { pid, gen }) : null;
}

function within<T>(asked: Promise<T>, ms: number): Promise<T | null> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms, null);
    asked.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}

/** 只能在刚确认过 `childStillOurs` 的同一个同步段里调(理由见文件头)。返回整棵是不是都结束了。 */
function taskkillWhileHeld(pid: number): boolean {
  try {
    execFileSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", timeout: 2_000, windowsHide: true });
    return true;
  } catch {
    return false;
  }
}
