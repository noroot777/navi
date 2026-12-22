// 飞书卡片上的链接指明是哪台本机（docs/hub.md 6.7、第 7 节；hub-local/feishu-link.ts withOwnMachine）。
//
//   · 深链地址是绑着的那台 Hub：任务链接、Bot 链接都带上本机自己的编号；绑定前就填着 Hub 地址的也一样；
//   · 没填、填的是别的地址（局域网、Tailscale、另一台 Hub）：一个字不加；
//   · 解绑后还带着（卡片链接解绑不回改，去掉编号会在 Hub 上打开同一账号名下的另一台）；换绑到另一台 Hub 后认新的；
//   · 重新绑定、重启之后编号都不变。
//
// 跑法：npm -w server run test:hub-machines
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { releaseTmpDb, requireTmpDb } from "./tmp-db.js";

const stage = mkdtempSync(join(tmpdir(), "navi-hub-link-"));
process.env.NAVI_DB = join(stage, "navi.db");
process.env.NAVI_RUNS_DIR = join(stage, "runs");
requireTmpDb("test-hub-machine-link");

try {
  const { ensureSchema } = await import("../src/db/index.js");
  const { DEFAULT_HUB_LOCAL_PERMISSIONS, hubMachineId } = await import("@navi/shared/hub");
  const { localIdentity, resetIdentityCache } = await import("../src/handoff-identity.js");
  const { updateHubState } = await import("../src/hub-local/state.js");
  const { taskLink } = await import("../src/im/cards.js");
  const { botLink } = await import("../src/im/bot-relay.js");
  await ensureSchema();

  const HUB = "https://navi.example.com";
  const id = hubMachineId(localIdentity().fingerprint);
  const view = { task: { id: "t1", projectId: "p 1" } };
  const bindTo = (hubUrl: string | null) => updateHubState((current) => ({
    ...current,
    binding: hubUrl && {
      hubUrl, bindingId: null, account: { userId: "u1", name: "张三", admin: false, admins: [] }, boundAt: new Date().toISOString(),
      enabled: true, permissions: { ...DEFAULT_HUB_LOCAL_PERMISSIONS }, feishuLinkPending: false,
    },
  }), { bump: true });
  const bare = (base: string) => `${base}/?project=p%201&task=t1`;
  const own = (base: string) => `${bare(base)}&machine=${id}`;

  assert.match(id, /^[0-9a-f]{8}$/);
  assert.equal(taskLink(HUB, view), bare(HUB), "从没绑过：原样");

  await bindTo(HUB);
  assert.equal(taskLink(HUB, view), own(HUB));
  assert.equal(taskLink(`${HUB}/`, view), `${HUB}//?project=p%201&task=t1&machine=${id}`, "结尾多一条斜杠也认得是它");
  assert.equal(botLink(HUB, { id: "b1" }), `${HUB}/?bot=b1&machine=${id}`);
  assert.equal(taskLink(null, view), null, "没填深链");
  assert.equal(botLink(null, { id: "b1" }), null);
  for (const elsewhere of ["http://mac.tailnet.ts.net:4317", "http://navi.example.com", "https://other-hub.example.com"]) {
    assert.equal(taskLink(elsewhere, view), bare(elsewhere), `${elsewhere} 不是绑着的那台 Hub`);
  }

  await bindTo(null);
  assert.equal(taskLink(HUB, view), own(HUB), "解绑后卡片还指着这一台");

  const other = "https://other-hub.example.com";
  await bindTo(other);
  assert.equal(taskLink(other, view), own(other));
  assert.equal(taskLink(HUB, view), bare(HUB), "认最近一次绑的那台");
  await bindTo(HUB);
  resetIdentityCache(); // 编号只由落盘的那对密钥决定：重启后重读还是它
  assert.equal(taskLink(HUB, view), own(HUB), "重新绑定后编号不变");

  console.log("✓ hub-machine-link：飞书链接带本机编号，别的地址不加，解绑后仍带，重新绑定不变");
} finally {
  await releaseTmpDb();
  rmSync(stage, { recursive: true, force: true });
}
