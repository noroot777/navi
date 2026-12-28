import { fileURLToPath } from "node:url";

/** 用跑着 Navi 的这个 node 起同目录下的另一个入口：`[程序, ...参数]`。源码直跑（tsx）时把加载器参数一起带上。 */
export function selfEntry(from: string, name: string): string[] {
  const source = from.endsWith(".ts");
  const loader = source ? process.execArgv.filter((arg) => !arg.startsWith("--inspect")) : [];
  return [process.execPath, ...loader, fileURLToPath(new URL(`./${name}.${source ? "ts" : "js"}`, from))];
}
