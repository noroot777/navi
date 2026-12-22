// 连 Hub 时认哪些根证书：Node 自带的（含 NODE_EXTRA_CA_CERTS）加系统证书库，效果同 `--use-system-ca`，但只作用于 Hub
// 这几条连接（outbound.ts）。
//
// 系统证书库会变：用户照「证书不受信」的提示装上公司的根证书、公司下发新的、撤掉旧的。Node 在一个进程里只读它一次——
// `tls.getCACertificates("system")` 第一次的结果冻结在模块变量里，之后再调拿到的是同一个数组。所以每次都起一个只干这件事的
// 短命 Node 进程去读（几十到几百毫秒，不堵主进程），结果留五分钟；证书没过校验时当场丢掉（forgetTrustedCa），下一次连就按
// 新装的认，不用等，也不用重启服务。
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
let lastSystem: string[] | null = null;
let trusted: { at: number; ca: Promise<string[]> } | null = null;

async function load(): Promise<string[]> {
  try {
    lastSystem = await read();
  } catch (error) {
    // 读不出来不等于系统不信任何证书：沿用上一次读到的；一次都没读到过，用本进程自己读的那份。
    console.warn(`[navi] Hub 连接：读系统证书库失败，沿用${lastSystem ? "上次读到的" : "本进程启动后第一次读到的"}：${(error as Error).message.slice(0, 300)}`);
    try {
      lastSystem ??= tls.getCACertificates("system");
    } catch { /* 这份也读不到：只认 Node 自带的 */ }
  }
  return [...new Set([...tls.getCACertificates("default"), ...(lastSystem ?? [])])];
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
