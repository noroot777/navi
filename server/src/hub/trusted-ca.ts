// 连 Hub 时认哪些根证书：Node 自带的、NODE_EXTRA_CA_CERTS 额外给的，加系统证书库此刻的那些。只作用于 Hub 这几条连接
// （outbound.ts）。
//
// 系统证书库会变：用户照「证书不受信」的提示装上公司的根证书、公司下发新的、撤掉旧的。Node 在一个进程里只读它一次——
// `tls.getCACertificates("system")` 第一次的结果冻结在模块变量里，之后再调拿到的是同一个数组。所以每次都起一个只干这件事的
// 短命 Node 进程去读（几十到几百毫秒，不堵主进程），结果留五分钟；证书没过校验时当场丢掉（forgetTrustedCa），下一次连就按
// 新装的认，不用等，也不用重启服务。
//
// 名单里的系统证书只有这一个来源，本进程自己那份冻结的一处都不用——混进来一处，撤掉的证书就又回来了。
import tls from "node:tls";
import { execFileText } from "../exec.js";

const SYSTEM_CA_TTL_MS = 5 * 60_000;
const READ_TIMEOUT_MS = 8_000;
const READ_SCRIPT = `process.stdout.write(JSON.stringify(require("node:tls").getCACertificates("system")))`;

/** 此刻系统证书库里的根证书（PEM）。另起进程读，所以每次都是新的。 */
export async function readSystemCa(): Promise<string[]> {
  const { NODE_OPTIONS: _inherited, ...env } = process.env;
  const { stdout } = await execFileText(process.execPath, ["-e", READ_SCRIPT], { timeout: READ_TIMEOUT_MS, maxBuffer: 32 * 1024 * 1024, env });
  const list: unknown = JSON.parse(stdout);
  if (!Array.isArray(list)) throw new Error("读出来的不是证书列表");
  return list.filter((cert): cert is string => typeof cert === "string");
}

let read = readSystemCa;
/** 最近一次读成的那份；`turn` 是第几次发起的读取 */
let lastSystem: { turn: number; certs: string[] } | null = null;
let turns = 0;
let trusted: { at: number; ca: Promise<string[]> } | null = null;

/**
 * 不随系统证书库变的那部分。不能直接拿 `default`：带着 `--use-system-ca`（或 NODE_USE_SYSTEM_CA）启动时，它里面混着启动那一刻
 * 的系统证书。也不能直接用自带的加额外的：带着 `--use-openssl-ca` 启动的，`default` 里本来就没有自带的那些。
 */
function fixedCa(): string[] {
  const text = (pem: string) => pem.replace(/\s+/g, ""); // 同一张证书，各份名单里末尾的换行不一定一样
  const fixed = new Set([...tls.getCACertificates("bundled"), ...tls.getCACertificates("extra")].map(text));
  return tls.getCACertificates("default").filter((cert) => fixed.has(text(cert)));
}

async function load(): Promise<string[]> {
  const turn = ++turns;
  try {
    const certs = await read();
    // 早发起的可能晚回来，不许盖掉后发起的读到的
    if (!lastSystem || turn > lastSystem.turn) lastSystem = { turn, certs };
    return [...new Set([...fixedCa(), ...certs])];
  } catch (error) {
    // 读不出来不等于系统不信任何证书：这一次沿用上次读成的（没有就只认固定的那部分），但不留着用，下一次连接重新读。
    if (turn === turns) trusted = null;
    console.warn(`[navi] Hub 连接：读系统证书库失败，${lastSystem ? "这一次沿用上次读到的" : "这一次不认系统证书库里的证书"}：${(error as Error).message.slice(0, 300)}`);
    return [...new Set([...fixedCa(), ...(lastSystem?.certs ?? [])])];
  }
}

export function hubTrustedCa(): Promise<string[]> {
  if (!trusted || Date.now() - trusted.at >= SYSTEM_CA_TTL_MS) trusted = { at: Date.now(), ca: load() };
  return trusted.ca;
}

/** 照手上这份名单没过校验：丢掉，下一次连接重新读系统证书库 */
export function forgetTrustedCa(): void {
  trusted = null;
}

/** 测试用：换掉「读系统证书库」那一步，并清空缓存。不传参数即恢复真实的读法 */
export function setSystemCaReaderForTests(next?: () => Promise<string[]>): void {
  read = next ?? readSystemCa;
  lastSystem = null;
  trusted = null;
}
