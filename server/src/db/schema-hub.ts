// Hub 的账号 ↔ 本机绑定（docs/hub.md 6.1）。读写都在 hub/bindings.ts。文件后半是本机这一侧的两张表。
//
// 只有 Hub（多人 + workplace=local）往里写；别的实例恒为空。建表照常建，是为了让 `navi hub …` 管理命令
// 和服务读同一份 schema，不用分「是不是 Hub」两套。
//
// 一个账号可以有好几行（公司和家里各一台）。指纹上的唯一索引是永久的：一台机器同一时刻只属于一个账号。
import { index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import type { Client } from "./node-sqlite-client.js";

export const hubBindings = sqliteTable(
  "hub_bindings",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull(),
    /** 本机 ed25519 公钥（SPKI DER）的 sha256 hex，同 handoff-identity.ts `fingerprintOf`。 */
    fingerprint: text("fingerprint").notNull(),
    /** 公钥本体（SPKI DER 的 base64）：隧道握手时拿它验签。 */
    publicKey: text("public_key").notNull(),
    /** 本机绑定时自报的机器名。 */
    machineName: text("machine_name").notNull().default(""),
    /** 机主在 Hub 上起的名字，空串 = 没起、用上面那个。 */
    customName: text("custom_name").notNull().default(""),
    boundAt: text("bound_at").notNull(),
    // 下面三列由隧道那一层在握手、心跳时写（第 14 节第 5 条）。
    lastSeenAt: text("last_seen_at"),
    lastVersion: text("last_version"),
    lastWebHash: text("last_web_hash"),
    /** 访问代号：停用这个账号时换一个，随握手应答告诉本机，本机据此作废此前经 Hub 签发的预览凭证（docs/hub.md 13.7）。 */
    accessEpoch: text("access_epoch").notNull().default(""),
  },
  (t) => ({
    fingerprintIdx: uniqueIndex("hub_bindings_fingerprint_idx").on(t.fingerprint),
    userIdx: index("hub_bindings_user_idx").on(t.userId),
  }),
);

// 绑定码：登录 Hub 的人在「我的账号 → 绑定本机」拿到，填进本机设置。只存哈希（同 user_invites）。
export const hubBindCodes = sqliteTable(
  "hub_bind_codes",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull(),
    codeHash: text("code_hash").notNull(),
    createdAt: text("created_at").notNull(),
    expiresAt: text("expires_at").notNull(),
    /** 非空 = 已经换成了一条绑定，或者被同一个人新要的码顶掉了。 */
    usedAt: text("used_at"),
    /** 这个码换来的那条绑定（hub_bindings.id）；没换成、被新码顶掉的是 null。 */
    bindingId: text("binding_id"),
  },
  (t) => ({
    codeIdx: uniqueIndex("hub_bind_codes_code_idx").on(t.codeHash),
    userIdx: index("hub_bind_codes_user_idx").on(t.userId),
  }),
);

/**
 * 本机撤回过的绑定号（墓碑，hub/bindings.ts `unbindInstance`）。撤回和创建可能乱序到达：撤回先到时那一号还不存在，
 * 只删「此刻有的」管不住之后迟到的创建。记下这一号已经撤回，之后带这一号的绑定一律拒，两边在 Hub 上就有唯一的
 * 先后。只需留到不可能再有带这一号的请求被收下：绑定请求的签名时间戳 Hub 只收前后 2 分钟，留 1 小时。
 */
export const hubBindingTombstones = sqliteTable("hub_binding_tombstones", {
  bindingId: text("binding_id").primaryKey(),
  fingerprint: text("fingerprint").notNull(),
  at: text("at").notNull(),
});

// ── 本机这一侧（docs/hub.md 6、7）：本机绑了哪台 Hub、权限开关、经 Hub 来的操作留账 ─────────────────────
// 读写在 hub-local/state.ts、hub-local/audit.ts。只有绑过 Hub 的本机往里写；Hub 自己恒为空。不进预览库
// （preview-seed.ts 的表名单里没有它们）：预览实例不连 Hub。

/** 一个键一份 JSON（同 im_meta）：`binding`、`cleanups` 两个键（hub-local/state.ts）。 */
export const hubLocalMeta = sqliteTable("hub_local_meta", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
  updatedAt: text("updated_at").notNull(),
});

export const hubLocalAudit = sqliteTable(
  "hub_local_audit",
  {
    id: text("id").primaryKey(),
    at: text("at").notNull(),
    hubUser: text("hub_user").notNull(),
    method: text("method").notNull(),
    path: text("path").notNull(),
    status: integer("status").notNull(),
    /** 被本机拒掉的原因；放行的是 null。 */
    denied: text("denied"),
  },
  (t) => ({ atIdx: index("hub_local_audit_at_idx").on(t.at) }),
);

export async function ensureHubSchema(client: Client): Promise<void> {
  await client.executeMultiple(`
    CREATE TABLE IF NOT EXISTS hub_bindings (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL, fingerprint TEXT NOT NULL, public_key TEXT NOT NULL,
      machine_name TEXT NOT NULL DEFAULT '', custom_name TEXT NOT NULL DEFAULT '', bound_at TEXT NOT NULL,
      last_seen_at TEXT, last_version TEXT, last_web_hash TEXT,
      access_epoch TEXT NOT NULL DEFAULT ''
    );
    CREATE UNIQUE INDEX IF NOT EXISTS hub_bindings_fingerprint_idx ON hub_bindings (fingerprint);
    CREATE INDEX IF NOT EXISTS hub_bindings_user_idx ON hub_bindings (user_id);
    CREATE TABLE IF NOT EXISTS hub_bind_codes (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL, code_hash TEXT NOT NULL,
      created_at TEXT NOT NULL, expires_at TEXT NOT NULL, used_at TEXT, binding_id TEXT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS hub_bind_codes_code_idx ON hub_bind_codes (code_hash);
    CREATE INDEX IF NOT EXISTS hub_bind_codes_user_idx ON hub_bind_codes (user_id);
    CREATE TABLE IF NOT EXISTS hub_binding_tombstones (binding_id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS hub_local_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS hub_local_audit (
      id TEXT PRIMARY KEY, at TEXT NOT NULL, hub_user TEXT NOT NULL, method TEXT NOT NULL, path TEXT NOT NULL,
      status INTEGER NOT NULL, denied TEXT
    );
    CREATE INDEX IF NOT EXISTS hub_local_audit_at_idx ON hub_local_audit (at);
  `);
  await addColumn(client, "hub_bindings", "access_epoch", "TEXT NOT NULL DEFAULT ''");
  await addColumn(client, "hub_bindings", "custom_name", "TEXT NOT NULL DEFAULT ''");
  await addColumn(client, "hub_bind_codes", "binding_id", "TEXT");
}

/**
 * 升级时服务和管理命令可能同时在建表：两边都看到没有这一列、都去加，后加的那个会报重名。加失败了再看一眼，列已经在了
 * 就是别的连接刚加上的；还没有，那是真的出错，照抛。
 */
async function addColumn(client: Client, table: string, column: string, definition: string): Promise<void> {
  const present = async () => (await client.execute(`PRAGMA table_info(${table})`)).rows.some((row) => row.name === column);
  if (await present()) return;
  try {
    await client.execute(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  } catch (error) {
    if (!(await present())) throw error;
  }
}
