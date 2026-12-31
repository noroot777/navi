// 手机系统通知的表（docs/hub.md 第 17 节）。前五张只有 Hub 往里写（hub/push/），最后一张是本机这一侧等着交给 Hub 的
// （hub-local/notices.ts）。都不进预览库（preview-seed.ts 的表名单里没有它们）：预览实例不推送。
import { index, integer, primaryKey, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import type { Client } from "./node-sqlite-client.js";

/** 登记着的手机。令牌全表唯一：换了账号登记，只归新的那个。 */
export const hubPushDevices = sqliteTable(
  "hub_push_devices",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull(),
    token: text("token").notNull(),
    environment: text("environment").$type<"development" | "production">().notNull(),
    name: text("name").notNull(),
    /** 登记那一刻这个账号的个人密钥（的哈希的哈希）。密钥重置以后对不上，这份登记就不算数了（hub/push/store.ts）。 */
    keyTag: text("key_tag").notNull(),
    registeredAt: text("registered_at").notNull(),
  },
  (t) => ({ tokenIdx: uniqueIndex("hub_push_devices_token_idx").on(t.token), userIdx: index("hub_push_devices_user_idx").on(t.userId) }),
);

/** 等着发给苹果的：一条通知 × 一部手机一行。通知内容只在这里落库，发完、过期、不该再发了就删。 */
export const hubPushJobs = sqliteTable(
  "hub_push_jobs",
  {
    /** 也是交给苹果的 apns-id（UUID）。 */
    id: text("id").primaryKey(),
    noticeId: text("notice_id").notNull(),
    userId: text("user_id").notNull(),
    deviceId: text("device_id").notNull(),
    fingerprint: text("fingerprint").notNull(),
    bindingId: text("binding_id").notNull(),
    /** 排上那一刻那份登记的 `key_tag`。个人密钥换过以后，同一部手机重新登记了也不把换之前排着的发给它。 */
    keyTag: text("key_tag").notNull(),
    /** HubNotice 的 JSON。 */
    notice: text("notice").notNull(),
    attempts: integer("attempts").notNull().default(0),
    /** 毫秒时间戳：什么时候可以（再）发、什么时候作废。 */
    dueAt: integer("due_at").notNull(),
    expiresAt: integer("expires_at").notNull(),
  },
  (t) => ({ dueIdx: index("hub_push_jobs_due_idx").on(t.dueAt), userIdx: index("hub_push_jobs_user_idx").on(t.userId) }),
);

/** 收过的通知（哪台机器、哪一条）：本机没收到答复会重送，靠它只发一次。不含内容。 */
export const hubPushSeen = sqliteTable(
  "hub_push_seen",
  { fingerprint: text("fingerprint").notNull(), noticeId: text("notice_id").notNull(), at: integer("at").notNull() },
  (t) => ({ pk: primaryKey({ columns: [t.fingerprint, t.noticeId] }), atIdx: index("hub_push_seen_at_idx").on(t.at) }),
);

/** 用过的一次性数：落库，Hub 重启后重放的请求照样认得出。 */
export const hubPushNonces = sqliteTable(
  "hub_push_nonces",
  { fingerprint: text("fingerprint").notNull(), nonce: text("nonce").notNull(), at: integer("at").notNull() },
  (t) => ({ pk: primaryKey({ columns: [t.fingerprint, t.nonce] }), atIdx: index("hub_push_nonces_at_idx").on(t.at) }),
);

/** 一个键一份 JSON：`problem` = 苹果最近一次不认密钥的原因（hub/push/store.ts）。 */
export const hubPushState = sqliteTable("hub_push_state", { key: text("key").primaryKey(), value: text("value").notNull() });

/** 本机这一侧：等着交给 Hub 的通知。交掉、过期、事情已经处理掉、绑定变了就删。 */
export const hubLocalNotices = sqliteTable(
  "hub_local_notices",
  {
    id: text("id").primaryKey(),
    /** 出事那一刻绑的是哪一条（hub-local/notices.ts bindingKey）：换绑之后不把旧的送到新 Hub。 */
    binding: text("binding").notNull(),
    taskId: text("task_id").notNull(),
    /** 是哪一件事（system-notify.ts 的 `<kind>:<value>`）：晚了再送之前，据此看它是不是还没处理。 */
    entry: text("entry").notNull(),
    /** HubNotice 的 JSON。 */
    notice: text("notice").notNull(),
    at: integer("at").notNull(),
  },
  (t) => ({ atIdx: index("hub_local_notices_at_idx").on(t.at) }),
);

export async function ensureHubPushSchema(client: Client): Promise<void> {
  await client.executeMultiple(`
    CREATE TABLE IF NOT EXISTS hub_push_devices (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL, token TEXT NOT NULL, environment TEXT NOT NULL, name TEXT NOT NULL,
      key_tag TEXT NOT NULL, registered_at TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS hub_push_devices_token_idx ON hub_push_devices (token);
    CREATE INDEX IF NOT EXISTS hub_push_devices_user_idx ON hub_push_devices (user_id);
    CREATE TABLE IF NOT EXISTS hub_push_jobs (
      id TEXT PRIMARY KEY, notice_id TEXT NOT NULL, user_id TEXT NOT NULL, device_id TEXT NOT NULL, fingerprint TEXT NOT NULL,
      binding_id TEXT NOT NULL, key_tag TEXT NOT NULL, notice TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, due_at INTEGER NOT NULL, expires_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS hub_push_jobs_due_idx ON hub_push_jobs (due_at);
    CREATE INDEX IF NOT EXISTS hub_push_jobs_user_idx ON hub_push_jobs (user_id);
    CREATE TABLE IF NOT EXISTS hub_push_seen (fingerprint TEXT NOT NULL, notice_id TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (fingerprint, notice_id));
    CREATE INDEX IF NOT EXISTS hub_push_seen_at_idx ON hub_push_seen (at);
    CREATE TABLE IF NOT EXISTS hub_push_nonces (fingerprint TEXT NOT NULL, nonce TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (fingerprint, nonce));
    CREATE INDEX IF NOT EXISTS hub_push_nonces_at_idx ON hub_push_nonces (at);
    CREATE TABLE IF NOT EXISTS hub_push_state (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS hub_local_notices (
      id TEXT PRIMARY KEY, binding TEXT NOT NULL, task_id TEXT NOT NULL, entry TEXT NOT NULL, notice TEXT NOT NULL, at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS hub_local_notices_at_idx ON hub_local_notices (at);
  `);
}
