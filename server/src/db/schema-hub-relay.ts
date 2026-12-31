// 推送中转的表（docs/hub.md 17.6），只有打开了「替别的 Hub 转发手机通知」的那台 Hub 往里写（hub/relay/）。
// 通知内容不在里面：转发是当场转手，密文不落库。
import { index, integer, primaryKey, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import type { Client } from "./node-sqlite-client.js";

/** 一份发送凭证：哪台 Hub 能给哪部手机发。一部手机（令牌）只有一份，换了 Hub 登记，旧的那份就没了。 */
export const hubRelayGrants = sqliteTable(
  "hub_relay_grants",
  {
    id: text("id").primaryKey(),
    /** 只存哈希：原文只在手机上，续和作废凭它。 */
    secretHash: text("secret_hash").notNull(),
    token: text("token").notNull(),
    environment: text("environment").$type<"development" | "production">().notNull(),
    /** 给哪台 Hub 用：它的公钥的指纹。 */
    hub: text("hub").notNull(),
    /** 手机最近一次来登记或续、最近一次用它发成。毫秒。太久没动静的删掉。 */
    registeredAt: integer("registered_at").notNull(),
    usedAt: integer("used_at").notNull(),
  },
  (t) => ({ tokenIdx: uniqueIndex("hub_relay_grants_token_idx").on(t.token), hubIdx: index("hub_relay_grants_hub_idx").on(t.hub) }),
);

/** 停用了的 Hub。 */
export const hubRelayBans = sqliteTable("hub_relay_bans", { hub: text("hub").primaryKey(), at: integer("at").notNull() });

/** 用过的：一次性数（`scope` 是 Hub 的指纹）、发成过的通知号（`scope` 是凭证）。落库，重启以后也认得出。 */
export const hubRelayUsed = sqliteTable(
  "hub_relay_used",
  { scope: text("scope").notNull(), id: text("id").notNull(), at: integer("at").notNull() },
  (t) => ({ pk: primaryKey({ columns: [t.scope, t.id] }), atIdx: index("hub_relay_used_at_idx").on(t.at) }),
);

/** 每天给每台 Hub 办成、没办成各多少（`outcome`：`sent` 或 `RelayRefusal`）。 */
export const hubRelayCounts = sqliteTable(
  "hub_relay_counts",
  { day: text("day").notNull(), hub: text("hub").notNull(), outcome: text("outcome").notNull(), count: integer("count").notNull() },
  (t) => ({ pk: primaryKey({ columns: [t.day, t.hub, t.outcome] }) }),
);

export async function ensureHubRelaySchema(client: Client): Promise<void> {
  await client.executeMultiple(`
    CREATE TABLE IF NOT EXISTS hub_relay_grants (
      id TEXT PRIMARY KEY, secret_hash TEXT NOT NULL, token TEXT NOT NULL, environment TEXT NOT NULL, hub TEXT NOT NULL,
      registered_at INTEGER NOT NULL, used_at INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS hub_relay_grants_token_idx ON hub_relay_grants (token);
    CREATE INDEX IF NOT EXISTS hub_relay_grants_hub_idx ON hub_relay_grants (hub);
    CREATE TABLE IF NOT EXISTS hub_relay_bans (hub TEXT PRIMARY KEY, at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS hub_relay_used (scope TEXT NOT NULL, id TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (scope, id));
    CREATE INDEX IF NOT EXISTS hub_relay_used_at_idx ON hub_relay_used (at);
    CREATE TABLE IF NOT EXISTS hub_relay_counts (day TEXT NOT NULL, hub TEXT NOT NULL, outcome TEXT NOT NULL, count INTEGER NOT NULL, PRIMARY KEY (day, hub, outcome));
  `);
}
