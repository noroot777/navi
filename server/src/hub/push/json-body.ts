import type { Context } from "hono";
import { readCapped } from "../read-capped.js";

const MAX_BODY_BYTES = 32 * 1024;

/** 正文是一个 JSON 对象就给它，太大、不是的都当成空的：缺什么由调用方说。 */
export async function jsonBody(c: Context): Promise<Record<string, unknown>> {
  const raw = await readCapped(c.req.raw, MAX_BODY_BYTES);
  try {
    const body: unknown = JSON.parse(raw?.toString("utf8") ?? "");
    return typeof body === "object" && body !== null && !Array.isArray(body) ? body as Record<string, unknown> : {};
  } catch {
    return {};
  }
}
