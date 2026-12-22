// `navi hub import-web / fetch-web / list-web / set` 的本体（docs/hub.md 5.2、5.3、10.6）。登记在 hub-cli.ts。
//
// 直接写数据目录里的产物仓库，服务跑着也能执行：仓库的发布是原子 rename、来源只增（web-store.ts），服务那边
// 按 builds 目录的 mtime 发现变化，下一次发页面就改发新的。
import { readFileSync } from "node:fs";
import { userInfo } from "node:os";
import { ensureSchema } from "../db/index.js";
import { invalidateInstanceConfig, instanceConfig } from "../auth/mode.js";
import { releasePublicKey } from "./release-key.js";
import { HubSettingError, normalizeDownloadBase, setPreviewUrl, setWebDownloadBase, webDownloadBase } from "./settings.js";
import { downloadOfficial } from "./web-fetch.js";
import { WebStore, WebStoreError, hubWebStoreDir, type ImportOutcome } from "./web-store.js";
import { isOfficialVersion, type HubWebClaim } from "@navi/shared/hub";

class Refusal extends Error {}

async function run(body: () => Promise<number>, usage: string): Promise<number> {
  try {
    await ensureSchema();
    invalidateInstanceConfig();
    const { mode, workplace } = await instanceConfig();
    if (mode !== "multi" || workplace !== "local") throw new Refusal("这台不是 Hub（navi hub init 之后才有产物仓库）");
    return await body();
  } catch (error) {
    if (error instanceof UsageError) { console.error(`${error.message}\n${usage}`); return 2; }
    if (error instanceof Refusal || error instanceof WebStoreError || error instanceof HubSettingError) { console.error(error.message); return 1; }
    throw error;
  }
}

class UsageError extends Error {}

const SOURCE: Record<HubWebClaim["source"], string> = { download: "发布地址下载", cli: "命令行导入", upload: "本机设置上传", bundled: "随 Hub 安装" };

const claimText = (claim: HubWebClaim): string =>
  `${claim.version}${claim.signed ? "" : "（未签名）"} · ${SOURCE[claim.source] ?? claim.source}${claim.by ? ` · ${claim.by}` : ""} · ${claim.importedAt}`;

function report(outcome: ImportOutcome): void {
  const build = outcome.build;
  console.log(`${outcome.already ? "仓库里本来就有这一份，追加了来源" : "已导入"}：${outcome.claim.version}${outcome.claim.signed ? "（官方签名）" : "（未签名）"}`);
  console.log(`  指纹 ${build.webHash}`);
  console.log(`  ${Object.keys(build.files).length} 个文件，${build.bytes} 字节`);
  console.log("  报出这个指纹的本机，Hub 现在就会把它发给对应的浏览器。");
}

const IMPORT_USAGE = "用法：navi hub import-web <navi-web-<版本>.tar.gz> [--allow-unsigned]";

export const importWeb = (args: string[]) => run(async () => {
  const allowUnsigned = args.includes("--allow-unsigned");
  const files = args.filter((arg) => arg !== "--allow-unsigned");
  const unknown = files.find((arg) => arg.startsWith("--"));
  if (unknown) throw new UsageError(`不认识的参数：${unknown}`);
  if (files.length !== 1) throw new UsageError("要给一个产物包");
  let gz: Buffer;
  try {
    gz = readFileSync(files[0]!);
  } catch (error) {
    throw new Refusal(`读不了 ${files[0]}：${(error as Error).message}`);
  }
  const store = new WebStore(hubWebStoreDir());
  report(await store.importBundle(gz, { allowUnsigned, releasePublicKey: releasePublicKey(), source: "cli", by: userInfo().username }));
  return 0;
}, IMPORT_USAGE);

const FETCH_USAGE = "用法：navi hub fetch-web <x.y.z> [--from <下载地址前缀>]";

export const fetchWeb = (args: string[]) => run(async () => {
  const at = args.indexOf("--from");
  const from = at >= 0 ? args[at + 1] : undefined;
  if (at >= 0 && !from) throw new UsageError("--from 后面要跟一个地址");
  const rest = args.filter((_, i) => at < 0 || (i !== at && i !== at + 1));
  if (rest.length !== 1 || rest[0]!.startsWith("--")) throw new UsageError("要给一个版本号");
  const version = rest[0]!.replace(/^v/, "");
  if (!isOfficialVersion(version)) throw new UsageError(`只能预先拉取官方版本（x.y.z）：${version}。自己构建的前端用 navi hub import-web --allow-unsigned`);
  const base = from ? normalizeDownloadBase(from) : await webDownloadBase();
  const store = new WebStore(hubWebStoreDir());
  console.log(`从 ${base} 下载 ${version} 的前端……`);
  report(await downloadOfficial(store, version, base));
  return 0;
}, FETCH_USAGE);

export const listWeb = (args: string[]) => run(async () => {
  if (args.length) throw new UsageError("navi hub list-web 不收参数");
  const builds = new WebStore(hubWebStoreDir()).list();
  for (const build of builds) {
    console.log(`${build.version}\t${build.webHash.slice(0, 12)}\t${build.signed ? "官方" : "自编译"}\t${build.files} 个文件\t上次被请求 ${build.lastUsedAt ?? "从没有"}`);
    for (const claim of build.claims) console.log(`    ${claimText(claim)}`);
  }
  if (!builds.length) console.log("（仓库里还没有任何前端）");
  return 0;
}, "用法：navi hub list-web");

const SET_USAGE = "用法：navi hub set web-download-base <地址|default>\n      navi hub set preview-url <https://preview.你的域名|off>";

export const set = (args: string[]) => run(async () => {
  const [key, value, ...extra] = args;
  if ((key !== "web-download-base" && key !== "preview-url") || value === undefined || extra.length) throw new UsageError("只认 web-download-base 和 preview-url");
  if (key === "preview-url") {
    const saved = await setPreviewUrl(value);
    console.log(saved ? `预览域名：${saved}。DNS、证书和 nginx 要另外配好，步骤见 docs/hub-deploy.md 第 10 节` : "不提供预览了");
    console.log("服务跑着也立刻生效；已经打开的页面刷新一次。");
    return 0;
  }
  const saved = await setWebDownloadBase(value);
  console.log(saved ? `官方前端改从这里下载：${saved}` : `官方前端改回从缺省地址下载：${await webDownloadBase()}`);
  console.log("服务跑着也立刻生效。");
  return 0;
}, SET_USAGE);
