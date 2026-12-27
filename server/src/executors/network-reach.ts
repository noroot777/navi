// Windows 上，路径在连不上的网络位置里时，碰一下盘要等系统超时：真机上一个关着的主机是 21 秒。起跑那一段解真实路径、
// 取文件编号都是同步的（write-confine.ts），等的时候整个 Navi 都停着。所以先在这里异步探一下，连不上的记下来，后面不碰。
import { stat } from "node:fs/promises";
import { connect } from "node:net";

const WAIT_MS = 2000;

/** 路径所在的那台主机（`//主机`）或那个盘（`z:`）；认不出是 null。 */
export const siteOf = (path: string): string | null => /^(\/\/[^/]+|[a-z]:)/i.exec(path.replace(/\\/g, "/"))?.[0].toLowerCase() ?? null;

/** 共享走的是 445 端口。不用 `stat` 探主机：那要占住一个文件线程直到系统超时，几台主机一起连不上就把线程占光了。 */
function hostAnswers(host: string): Promise<boolean> {
  return new Promise((done) => {
    const socket = connect({ host, port: 445 });
    const end = (ok: boolean) => { clearTimeout(timer); socket.destroy(); done(ok); };
    const timer = setTimeout(() => end(false), WAIT_MS);
    socket.once("connect", () => end(true)).once("error", () => end(false));
  });
}

/** 盘符可能映射到别的机器，不碰就不知道是不是，只好 `stat` 一下它的根。没有这个盘的当场就回，不算连不上。 */
function driveAnswers(drive: string): Promise<boolean> {
  return new Promise((done) => {
    const timer = setTimeout(() => done(false), WAIT_MS);
    const end = () => { clearTimeout(timer); done(true); };
    stat(`${drive}/`).then(end, end);
  });
}

/** 这些路径里连不上的主机和盘。WSL 的 `\\wsl$` 在本机，不走 445。 */
export async function unreachableSites(
  paths: readonly string[], answers = (site: string) => site.startsWith("//") ? hostAnswers(site.slice(2)) : driveAnswers(site),
): Promise<string[]> {
  const sites = [...new Set(paths.map(siteOf).filter((site): site is string => !!site && !/^\/\/(wsl\$|wsl\.localhost)$/.test(site)))];
  const up = await Promise.all(sites.map(answers));
  return sites.filter((_site, index) => !up[index]);
}
