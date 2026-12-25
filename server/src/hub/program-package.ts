// Hub 更新自己用的那个包（docs/hub.md 10.6）：最新是哪一版、下载、验发布签名、解包、试着跑一下。
//
// 只收官方发布的：签名盖住文件名和 sha256（shared `serverPackageCanonical`），验过才解包。所以下载地址是镜像、是 http
// 都不要紧，最坏只是下不成。
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { readFile, statfs, unlink } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { serverPackageCanonical } from "@navi/shared/hub";
import { DEFAULT_WEB_DOWNLOAD_BASE } from "./release-key.js";
import { verifySigned } from "./web-bundle.js";

const run = promisify(execFile);

/** 说给管理员听的失败原因。 */
export class ProgramError extends Error {}

const LOOKUP_TIMEOUT_MS = 15_000;
/** 这么久一个字节都没来就算断了；慢但还在动的不掐。 */
const STALL_MS = 60_000;
const MAX_PACKAGE_BYTES = 1024 * 1024 * 1024;
/** 包、解开的、换下来的库同时在盘上：解开约是包的 4 倍。 */
const ROOM_FACTOR = 6;

const why = (error: unknown): string => {
  const cause = (error as Error).cause;
  return cause instanceof Error && cause.message ? cause.message : (error as Error).message;
};

/** 下载地址前缀 → 「最新一版」的地址：`…/releases/download` 旁边的 `…/releases/latest`，GitHub 会跳到 `…/tag/v<版本>`。 */
const latestUrl = (base: string): string | null => (/\/releases\/download$/.test(base) ? base.replace(/\/download$/, "/latest") : null);

/** 最新的官方版本。镜像答不出来时直接问 GitHub。 */
export async function latestVersion(base: string): Promise<string> {
  const urls = [...new Set([latestUrl(base), latestUrl(DEFAULT_WEB_DOWNLOAD_BASE)])].filter((url) => url !== null);
  let last = "";
  for (const url of urls) {
    try {
      const response = await fetch(url, { method: "HEAD", redirect: "manual", signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS) });
      const version = /\/tag\/v(\d+\.\d+\.\d+)$/.exec(response.headers.get("location") ?? "")?.[1];
      if (version) return version;
      last = `${url} 没有说最新是哪一版（HTTP ${response.status}）`;
    } catch (error) {
      last = `连不上 ${url}：${why(error)}`;
    }
  }
  throw new ProgramError(last);
}

export const packageName = (version: string, arch: string = process.arch): string => `navi-${version}-linux-${arch}.tar.gz`;

async function open(url: string, signal: AbortSignal): Promise<Response> {
  let response: Response;
  try {
    response = await fetch(url, { signal, redirect: "follow" });
  } catch (error) {
    throw new ProgramError(`连不上 ${url}：${why(error)}`);
  }
  if (!response.ok) throw new ProgramError(`下载 ${url} 失败：HTTP ${response.status}`);
  return response;
}

/** 下载这一版的包到 `dir`，验过签名才回它的路径；验不过的当场删掉。 */
export async function downloadPackage(input: {
  base: string; version: string; dir: string; publicKey: string; onProgress: (received: number, total: number) => void;
}): Promise<string> {
  const name = packageName(input.version);
  const url = `${input.base.replace(/\/+$/, "")}/v${input.version}/${name}`;
  const signature = (await (await open(`${url}.sig`, AbortSignal.timeout(LOOKUP_TIMEOUT_MS))).text()).trim();

  const abort = new AbortController();
  const stall = setTimeout(() => abort.abort(new Error(`${STALL_MS / 1000} 秒没有收到数据`)), STALL_MS);
  const file = join(input.dir, name);
  try {
    const response = await open(url, abort.signal);
    const total = Number(response.headers.get("content-length") ?? 0);
    if (total > MAX_PACKAGE_BYTES) throw new ProgramError(`${url} 有 ${total} 字节，超过上限`);
    const { bavail, bsize } = await statfs(input.dir);
    if (bavail * bsize < total * ROOM_FACTOR) {
      throw new ProgramError(`磁盘空间不够：更新要用 ${Math.ceil((total * ROOM_FACTOR) / 1024 / 1024)}MB，只剩 ${Math.floor((bavail * bsize) / 1024 / 1024)}MB`);
    }
    const hash = createHash("sha256");
    let received = 0;
    const count = async function* (source: AsyncIterable<Uint8Array>) {
      for await (const chunk of source) {
        stall.refresh();
        received += chunk.length;
        if (received > MAX_PACKAGE_BYTES) throw new ProgramError(`${url} 超过 ${MAX_PACKAGE_BYTES} 字节，不收`);
        hash.update(chunk);
        input.onProgress(received, total);
        yield chunk;
      }
    };
    await pipeline(Readable.fromWeb(response.body as never), count, createWriteStream(file, { mode: 0o600 }));
    if (!verifySigned(input.publicKey, serverPackageCanonical(name, hash.digest("hex")), signature)) {
      throw new ProgramError(`${name} 的发布签名验不过：下到的不是官方发布的那一份，没有使用`);
    }
    return file;
  } catch (error) {
    await unlink(file).catch(() => {});
    if (error instanceof ProgramError) throw error;
    throw new ProgramError(`下载 ${url} 中断：${why(error)}`);
  } finally {
    clearTimeout(stall);
  }
}

/** 解开包，核对里面就是这一版，再用它自带的 node 跑一下 `navi --help`：这台机器上跑不起来的，换过去之前就停。 */
export async function unpackProgram(file: string, version: string, dir: string): Promise<string> {
  const root = join(dir, `navi-${version}`);
  try {
    await run("tar", ["-xzf", file, "-C", dir, "--no-same-owner"], { timeout: 10 * 60_000 });
  } catch (error) {
    throw new ProgramError(`解不开 ${file}：${(error as Error).message}`);
  }
  await unlink(file);
  const manifest = await readFile(join(root, "app", "web", "build-manifest.json"), "utf8").then((text) => JSON.parse(text) as { version?: unknown }, () => null);
  if (manifest?.version !== version) throw new ProgramError(`包里写的版本是 ${String(manifest?.version ?? "（没有）")}，不是 ${version}`);
  try {
    const { stdout } = await run(join(root, "bin", "navi"), ["--help"], { timeout: 60_000, env: { ...process.env, NAVI_PROGRAM_BASE: root, NAVI_DATA_DIR: join(dir, "try"), NAVI_DB: "" } });
    if (!stdout.includes("navi serve")) throw new Error("没有正常回答");
  } catch (error) {
    throw new ProgramError(`${version} 在这台服务器上跑不起来：${(error as Error).message}`);
  }
  return root;
}
