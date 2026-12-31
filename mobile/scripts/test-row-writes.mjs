// 在手机上改名单里的一条（lib/rowWrites.ts、freshness.ts 的每条先后）。跑：cd mobile && npm run test:row-writes
// 2026-12-31 审查第 3 轮 R1：连着切两次分组模式，第一次的回执晚到，把第二次的结果盖了回去。钉住：同一条的请求一个接一个发，
// 回执不拿来画，没办成只撤那一步，改着的时候读到的不收，换了连接就停手。页面上的样子见 test-task-reads-ui.mjs。
import assert from "node:assert/strict";
import { claimRow, isBuried, issueTicket, mergeRows, nextEpoch, settleRow, StaleConnectionError } from "../src/lib/freshness.ts";
import { RowWrites } from "../src/lib/rowWrites.ts";

const tick = () => new Promise((resolve) => setTimeout(resolve));
/** 一台假的手机：`sent` 是真发出去的，各自什么时候回、成不成由测试定。 */
const open = (rows) => {
  const phone = { rows, sent: [], aligned: 0 };
  const writes = new RowWrites("groups", {
    find: (id) => phone.rows.find((row) => row.id === id),
    show: (id, row) => {
      phone.rows = !row ? phone.rows.filter((one) => one.id !== id)
        : phone.rows.some((one) => one.id === id) ? phone.rows.map((one) => (one.id === id ? row : one)) : [...phone.rows, row];
    },
    aligned: () => { phone.aligned += 1; },
  });
  phone.change = (id, name, edit) => {
    const said = writes.change(id, edit, () => new Promise((yes, no) => phone.sent.push({ name, yes, no })));
    said.catch(() => {});
    return said;
  };
  phone.read = (found, ticket = issueTicket()) => { phone.rows = mergeRows("groups", found, phone.rows, ticket); };
  return phone;
};
const names = (phone) => phone.sent.map((one) => one.name);
const mode = (value) => (row) => ({ ...row, mode: value });

{
  const phone = open([{ id: "g", mode: "parallel", paused: false }, { id: "h", mode: "serial", paused: false }]);
  const early = issueTicket();
  const first = phone.change("g", "串行", mode("serial"));
  const second = phone.change("g", "并行", mode("parallel"));
  phone.change("h", "另一条", mode("parallel"));
  assert.equal(phone.rows[0].mode, "parallel", "点完就是最后点的那个");
  await tick();
  assert.deepEqual(names(phone), ["串行", "另一条"], "同一条的后一个等着，别的条不用等");
  phone.read([{ id: "g", mode: "serial", paused: true }, { id: "h", mode: "serial", paused: false }]);
  assert.deepEqual(phone.rows.map((row) => row.mode), ["parallel", "parallel"], "改着的时候读到的不收");
  assert.ok(!claimRow("groups", "g", issueTicket()), "单独读到的也不收");

  phone.sent[0].yes({ id: "g", mode: "serial", paused: true });
  assert.deepEqual(await first, { id: "g", mode: "serial", paused: true }, "回执交给调用的人");
  assert.deepEqual(phone.rows[0], { id: "g", mode: "parallel", paused: false }, "晚到的回执盖不掉后点的");
  assert.equal(phone.aligned, 0, "这一条还没完，先不重拉");
  await tick();
  assert.deepEqual(names(phone), ["串行", "另一条", "并行"]);
  phone.sent[2].yes({});
  await second;
  assert.equal(phone.aligned, 1);
  phone.read([{ id: "g", mode: "serial", paused: false }], early);
  assert.equal(phone.rows[0].mode, "parallel", "改之前发出去的读取看不到它，不收");
  phone.sent[1].yes({});
  await tick();
  phone.read([{ id: "g", mode: "serial", paused: true }, { id: "h", mode: "parallel", paused: false }]);
  assert.deepEqual(phone.rows[0], { id: "g", mode: "serial", paused: true }, "全办完以后读到的照常认");
}

// 没办成只撤那一步；前一步没办成，后一步照样发。
{
  const phone = open([{ id: "f", mode: "parallel", name: "旧" }]);
  const first = phone.change("f", "改名", (row) => ({ ...row, name: "新" }));
  const second = phone.change("f", "串行", mode("serial"));
  await tick();
  phone.sent[0].no(new Error("重名"));
  await assert.rejects(first, /重名/);
  assert.deepEqual(phone.rows[0], { id: "f", mode: "serial", name: "旧" });
  await tick();
  phone.sent[1].yes({});
  await second;
  assert.deepEqual([phone.rows[0], phone.aligned], [{ id: "f", mode: "serial", name: "旧" }, 1]);
}

// 删：没删成回来，删成了谁也带不回来。
{
  const phone = open([{ id: "d", mode: "parallel" }]);
  const refused = phone.change("d", "删", () => null);
  assert.deepEqual(phone.rows, []);
  await tick();
  phone.sent[0].no(new Error("不行"));
  await assert.rejects(refused);
  assert.deepEqual(phone.rows, [{ id: "d", mode: "parallel" }]);
  const gone = phone.change("d", "再删", () => null);
  await tick();
  phone.sent[1].yes({});
  await gone;
  phone.read([{ id: "d", mode: "parallel" }, { id: "e", mode: "parallel" }]);
  assert.deepEqual(phone.rows.map((row) => row.id), ["e"]);
  assert.ok(isBuried("groups", "d") && !claimRow("groups", "d", issueTicket()));
}

// 换了连接：排着的不发，发出去的回来了也不写；那一台上同名的一条从头算。
{
  const phone = open([{ id: "s", mode: "parallel" }]);
  const first = phone.change("s", "串行", mode("serial")), second = phone.change("s", "并行", mode("parallel"));
  await tick();
  nextEpoch();
  phone.rows = [{ id: "s", mode: "别处的" }];
  phone.sent[0].yes({});
  await first;
  await assert.rejects(second, StaleConnectionError);
  assert.deepEqual([names(phone), phone.rows, phone.aligned], [["串行"], [{ id: "s", mode: "别处的" }], 0]);
  assert.ok(claimRow("groups", "s", issueTicket()), "上一台占着的不挡这一台");
  phone.change("s", "这一台的", mode("serial"));
  await tick();
  assert.deepEqual(names(phone), ["串行", "这一台的"]);
}

// 刚建成的那条：建成之前发出去的名单里没有它，不算删。
{
  const before = issueTicket();
  settleRow("groups", "n");
  assert.deepEqual(mergeRows("groups", [], [{ id: "n" }], before), [{ id: "n" }]);
  assert.deepEqual(mergeRows("groups", [], [{ id: "n" }], issueTicket()), []);
}

console.log("PASS row writes: one row's requests go out one at a time, receipts never overwrite later taps, a refusal undoes only its own step, reads wait until the row settles, deletions stay deleted, and a new connection stops everything queued");
