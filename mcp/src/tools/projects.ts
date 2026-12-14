// 跨项目找东西：列出看得见的项目、按关键词搜任务。读任务与会话用 get_task / read_task_transcript。
//
// 「看得见」由服务端按回合凭证裁（server/src/auth/visibility.ts）：普通任务只看得见自己那个项目，
// Bot 看得见它设置里勾的那些（以主人的权限为上限）。这里不做任何过滤，只把接口翻成工具。
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { call, fail, ok } from "../runtime.js";

type ProjectRow = { id: string; name: string; repoPath: string; health?: { exists?: boolean; isRepo?: boolean } };
type SearchHit = {
  kind: "task" | "note"; id: string; title: string; status?: string; projectId: string; projectName: string | null;
  archived?: boolean; field: string; snippet: string; updatedAt: string;
};

export function registerProjectTools(server: McpServer): void {
  server.registerTool(
    "list_projects",
    {
      title: "列出项目",
      annotations: { readOnlyHint: true },
      description: "列出你看得见的项目：id、名字、仓库路径（可直接读里面的文件）。Bot 看见的是它设置里允许的那些项目。",
      inputSchema: {},
    },
    async () => {
      try {
        const rows = (await call("GET", "/projects")) as ProjectRow[];
        return ok(rows.map((row) => ({
          id: row.id, name: row.name, repoPath: row.repoPath,
          exists: row.health?.exists ?? null, isRepo: row.health?.isRepo ?? null,
        })));
      } catch (e) { return fail(e); }
    },
  );

  server.registerTool(
    "search_tasks",
    {
      title: "搜索任务",
      annotations: { readOnlyHint: true },
      description: "按关键词在你看得见的项目里搜任务（标题、正文、会话记录都搜）。空格分隔 = 同时包含，| = 任一，\"…\" = 短语。"
        + "返回 taskId、标题、状态、所在项目和命中片段；要看全文用 get_task / read_task_transcript。",
      inputSchema: {
        query: z.string().min(1),
        projectId: z.string().optional().describe("只搜这个项目"),
        limit: z.number().int().min(1).max(50).optional().describe("最多返回几条，缺省 20"),
      },
    },
    async ({ query, projectId, limit }) => {
      try {
        const params = new URLSearchParams({ q: query, type: "tasks" });
        if (projectId) params.set("projectId", projectId);
        const hits = (await call("GET", `/search?${params}`)) as SearchHit[];
        return ok(hits.filter((hit) => hit.kind === "task").slice(0, limit ?? 20).map((hit) => ({
          taskId: hit.id, title: hit.title, status: hit.status, archived: hit.archived ?? false,
          projectId: hit.projectId, projectName: hit.projectName, matched: hit.field, snippet: hit.snippet, updatedAt: hit.updatedAt,
        })));
      } catch (e) { return fail(e); }
    },
  );
}
