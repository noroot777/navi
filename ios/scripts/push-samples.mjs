// Hub 拼的通知内容，手机照着读：拿 server/src/hub/push/payload.ts 现场拼几条。
// 那个文件还从库那一侧取电脑名怎么叫，这里用不着，换成只回名字的一份，不连着把数据库也带进来。
import { registerHooks } from "node:module";
import { source } from "./shared-source.mjs";

const names = "data:text/javascript,export const machineName=(one)=>one.machineName;export const twinTag=()=>null;";

export async function pushSamples() {
  const hooks = registerHooks({
    resolve: (specifier, context, next) => specifier === "../machine-pick.js" ? { url: names, shortCircuit: true } : next(specifier, context),
  });
  try {
    const { noticePayload, testPayload } = await source("server/src/hub/push/payload.ts");
    const { hubMachineId } = await source("shared/src/hub.ts");
    const mac = { fingerprint: "AAAA1111bbbb2222", machineName: "书房 Mac" }, pc = { fingerprint: "cccc3333dddd4444", machineName: "台式机" };
    const notice = { id: "n1", at: "2026-12-30T12:00:00.000Z", taskId: "RGg2wo4LLh5Y", projectId: "p", kind: "failed", title: "修登录", subtitle: "navi", body: "失败了" };
    return [
      { content: JSON.parse(noticePayload(notice, mac, [mac])), task: notice.taskId, machine: hubMachineId(mac.fingerprint) },
      { content: JSON.parse(noticePayload({ ...notice, taskId: "other", body: "长".repeat(4000) }, pc, [mac, pc])), task: "other", machine: hubMachineId(pc.fingerprint) },
      { content: JSON.parse(testPayload()), task: null, machine: null },
    ].map(({ content, ...rest }) => ({ content: JSON.stringify(content), ...rest }));
  } finally { hooks.deregister(); }
}
