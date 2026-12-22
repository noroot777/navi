// 官方版本缺产物时从发布地址拉（docs/hub.md 5.3）。只拉形如 x.y.z 的版本，且必须带发布签名；同一版本同时
// 只拉一次；失败后一分钟内不重试，提示页如实说下载失败、给出离线导入的命令（国内服务器连 GitHub 不稳）。
//
// 完成的判据是**内容**，不是「这个版本号的包下载成功了」：官方这一版已经在仓库里、而本机要的指纹不是它，
// 说明本机那份不是官方产物（自己构建却沿用了官方版本号），再下载多少次也一样 —— 回 mismatch，由提示页让
// 管理员导入那份自编译产物。官方内容从哪知道都算：仓库里验签确认过的那份，或者这一次实际下载到的那份。
import { isOfficialVersion } from "@navi/shared/hub";
import { releasePublicKey, webBundleUrl } from "./release-key.js";
import { WebStoreError, type ImportOutcome, type WebStore } from "./web-store.js";

const RETRY_AFTER_MS = 60_000;
const DOWNLOAD_TIMEOUT_MS = 120_000;
const MAX_BUNDLE_BYTES = 256 * 1024 * 1024;

export type OfficialState = { state: "pending" } | { state: "failed"; error: string; url: string } | { state: "mismatch" };

/** 下载一个官方产物包并导入。CLI 的 `navi hub fetch-web` 和服务里的按需下载共用。 */
export async function downloadOfficial(store: WebStore, version: string, base: string): Promise<ImportOutcome> {
  const url = webBundleUrl(base, version);
  let response: Response;
  try {
    response = await fetch(url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS), redirect: "follow" });
  } catch (error) {
    throw new WebStoreError(`连不上 ${url}：${(error as Error).cause instanceof Error ? ((error as Error).cause as Error).message : (error as Error).message}`);
  }
  if (!response.ok) throw new WebStoreError(`下载 ${url} 失败：HTTP ${response.status}`);
  const declared = Number(response.headers.get("content-length") ?? 0);
  if (declared > MAX_BUNDLE_BYTES) throw new WebStoreError(`${url} 有 ${declared} 字节，超过上限`);
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
    size += chunk.length;
    if (size > MAX_BUNDLE_BYTES) throw new WebStoreError(`${url} 超过 ${MAX_BUNDLE_BYTES} 字节，不收`);
    chunks.push(Buffer.from(chunk));
  }
  const outcome = await store.importBundle(Buffer.concat(chunks), { allowUnsigned: false, releasePublicKey: releasePublicKey(), source: "download", by: "" });
  // 发布地址上放错了包：不当成这一版，否则页面永远在「正在准备」。
  if (outcome.claim.version !== version) throw new WebStoreError(`发布地址上 ${version} 的包里写的是 ${outcome.claim.version}`);
  return outcome;
}

export class OfficialFetcher {
  private readonly inflight = new Map<string, Promise<unknown>>();
  private readonly failed = new Map<string, { error: string; url: string; at: number }>();
  /** 版本号 → 这次从发布地址实际下载到的内容指纹。 */
  private readonly fetched = new Map<string, string>();

  constructor(private readonly store: WebStore, private readonly base: () => Promise<string>) {}

  /**
   * 本机要 `{version, webHash}`，仓库里没有。回 null = 这个版本不归它管（开发版），或者内容对得上（已经在
   * 仓库里了，调用方再取一次就有）。
   */
  async ensure(want: { version: string; webHash: string }): Promise<OfficialState | null> {
    const { version, webHash } = want;
    if (!isOfficialVersion(version)) return null;
    const known = this.store.officialBuildOf(version)?.webHash ?? this.fetched.get(version);
    if (known) return known === webHash ? null : { state: "mismatch" };
    if (this.inflight.has(version)) return { state: "pending" };
    const failed = this.failed.get(version);
    if (failed && Date.now() - failed.at < RETRY_AFTER_MS) return { state: "failed", error: failed.error, url: failed.url };
    // 先占住这个版本再 await：取下载地址要读库，两个同时到的请求都在这之前过了上面那句 has，就会各下一遍。
    const job: Promise<void> = (async () => {
      let url = "";
      try {
        const base = await this.base();
        url = webBundleUrl(base, version);
        const outcome = await downloadOfficial(this.store, version, base);
        this.failed.delete(version);
        this.fetched.set(version, outcome.build.webHash);
        console.log(`[navi] Hub 从发布地址取到了 ${version} 的前端（${outcome.build.webHash.slice(0, 12)}）`);
      } catch (error) {
        this.failed.set(version, { error: (error as Error).message, url, at: Date.now() });
        console.warn(`[navi] Hub 下载 ${version} 的前端失败：${(error as Error).message}`);
      }
    })().finally(() => { if (this.inflight.get(version) === job) this.inflight.delete(version); });
    this.inflight.set(version, job);
    return { state: "pending" };
  }
}
