// Hub 封好的通知，手机照着解、照着读：拿 server/src/hub/push/payload.ts 现场封几条，私钥一起给。
// 那个文件还从库那一侧取电脑名怎么叫，这里用不着，换成只回名字的一份，不连着把数据库也带进来。
import { generateKeyPairSync } from "node:crypto";
import { registerHooks } from "node:module";
import { source } from "./shared-source.mjs";

const names = "data:text/javascript,export const machineName=(one)=>one.machineName;export const twinTag=()=>null;";

export async function pushSamples() {
  const hooks = registerHooks({
    resolve: (specifier, context, next) => specifier === "../machine-pick.js" ? { url: names, shortCircuit: true }
      : next(specifier === "./seal.js" ? "./seal.ts" : specifier, context),
  });
  try {
    const { apnsPayload, noticeContent, sealFor, testContent } = await source("server/src/hub/push/payload.ts");
    const { hubMachineId } = await source("shared/src/hub.ts");
    const mac = { fingerprint: "AAAA1111bbbb2222", machineName: "书房 Mac" }, pc = { fingerprint: "cccc3333dddd4444", machineName: "台式机" };
    const notice = { id: "n1", at: "2026-12-30T12:00:00.000Z", taskId: "RGg2wo4LLh5Y", projectId: "p", kind: "failed", title: "修登录", subtitle: "navi", body: "失败了" };
    // 两种 DER 都是固定的一段头加 32 字节原文。
    const pair = generateKeyPairSync("x25519");
    const raw = (key, type) => key.export({ type, format: "der" }).subarray(-32).toString("base64");
    return {
      key: raw(pair.privateKey, "pkcs8"),
      notes: [
        { content: noticeContent(notice, mac, [mac]), title: notice.title, task: notice.taskId, machine: hubMachineId(mac.fingerprint) },
        { content: noticeContent({ ...notice, taskId: "other", body: "长".repeat(4000) }, pc, [mac, pc]), title: notice.title, task: "other", machine: hubMachineId(pc.fingerprint) },
        { content: noticeContent({ ...notice, taskId: "talk", kind: "bot_reply", title: "小助手", subtitle: "", body: "做完了。" }, mac, [mac]), title: "小助手", task: "talk", machine: hubMachineId(mac.fingerprint), bot: true },
        { content: testContent(), title: "Navi", task: null, machine: null },
      ].map(({ content, ...rest }) => ({ bot: false, content: apnsPayload(sealFor(raw(pair.publicKey, "spki"), content)), ...rest })),
    };
  } finally { hooks.deregister(); }
}
