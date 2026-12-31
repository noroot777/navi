# Hub 路由盘点与接口分流（[hub.md](hub.md) 的附表）

2026-12-21 按 `navi/4bh_6RZC` 分支（基于 main 02b8c5954）盘点。框架是 Hono 4 + `@hono/node-server`，约 430 个处理函数。

- 根 app 在 `server/src/main.ts:418`。`/api` 子路由在 `server/src/routes.ts:94` 建好后，挂到 `main.ts:459`。
- 下文路径**都相对 `/api`**，除非另写。

分流列的含义：

- **Hub**：Hub 用自己的库处理，不转发。
- **转发**：整段转给当前登录用户的本机。绑了几台时按网址参数 `machine` 挑，挑不出回 409；转发前去掉这个参数（hub.md 6.7）。
- **转发·默认关**：转发，但本机对 Hub 来源默认拒绝，机主可以在设置里打开（hub.md 6.4）。
- **不提供**：经 Hub 一律拒绝，回明确的报错。本机按「Hub 来源永不可用」再拒一道。

本机路由分类的权威在本机（hub.md 6.2）：逐条写在 `server/src/hub-local/route-table.ts`，回归 `test:hub-local` 枚举 work 装配注册的全部路由，没归类的就失败。下表是那份分类的初稿，有出入时以那份表为准。

## 1. 中间件顺序（main.ts）

| 行 | 内容 | Hub 关心的点 |
|---|---|---|
| 420 | `/api/*` 运行日志 | — |
| 423–431 | 实例绑定、启动完成前回 503、运行时交接闸 | 本机侧照旧 |
| **433** | **`mountPreviewProxy`，即 `/preview/*`，挂在登录闸之前** | 自己靠 token 鉴权，不走登录闸。经 Hub 只在预览域名上（hub.md 第 13 节） |
| 436 | 响应压缩 | Hub 原样透传 `content-encoding` |
| 441 | `authGate`（公开名单 `auth/middleware.ts:46-124`） | 本机要在这里加 Hub 来源那一支（同 `imGate`） |
| 444–458 | `resourceGate`、`botWriteGate`、`personalWriteGate`、接力身份、请求回执 | 本机侧照旧 |
| 459 | `app.route("/api", api)` | — |
| 469 | 未知 `/api/*` 回 JSON 404 | — |
| 475 | `/review/*` | 不提供 |
| 549–604 | `/mobile`、`/mobile/app/*` | 第一期不提供 |
| 607 | `/*` SPA（`serveSpa`，往 `index.html` 盖真人动作凭据） | **Hub 的产物仓库**（hub.md 第 5 节、3.4），按 `machine` 发那一台的版本（6.7） |

## 2. 接口分流表

### 账号与会话

| 路由 | 文件 | 分流 |
|---|---|---|
| `/auth/state` | `auth/routes.ts` | **Hub**。回 multi 和 Hub 标记、账号，以及 `hub: {bound, pick, machine, online, version, lastSeen, …}`，说的是请求指明的那一台（hub.md 6.7） |
| `/auth/login`、`/auth/logout`、`/auth/rotate-key` | `auth/routes.ts` | **Hub** |
| `/auth/setup`、`/auth/setup/preflight` | `auth/routes.ts` | **Hub**：Hub 上一律 409（没有网页向导，hub.md 10.3）。Linux 服务器版上首次设置和「补做」只认本机直连并带设置令牌 |
| `/auth/claim/:token[/confirm]` | `auth/routes.ts:301-337` | **Hub** |
| `/auth/recovery-hint` | `auth/routes.ts:354` | **Hub**，命令改成 `navi hub reset-admin` |
| `/users*`（CRUD、停用、恢复、邀请、重置密钥） | `auth/user-routes.ts`、`auth/routes.ts:364` | **Hub**。建账号时不填目录名和 git 信息 |
| `/auth/pair*`、`/remote-access*` | `auth/remote-access-routes.ts` | **不提供**（本机自己的配对，只在局域网用） |
| `/auth/project-invite/:token`、`/projects/:id/members*`、`/projects/:id/invite*` | `auth/user-routes.ts:309-468` | **不提供**（跨用户共享） |
| `/me/cli-env*`、`/me/config/{export,import}` | `auth/personal-routes.ts` | 转发（管的是本机的 CLI） |
| `/settings`（GET/PATCH） | `routes.ts:205,207` | 转发（本机设置）。Hub 自己的设置走 `/hub/settings` |
| 新增 `/hub/*`：绑定码、绑定列表、解绑、在线状态、产物列表和导入、Hub 设置、健康检查 | `hub/routes.ts` | **Hub**（浏览器 ↔ Hub 的接口，全部由 Hub 自己处理，不转发）。已有：`POST /hub/bind-code`、`GET /hub/bindings`、`GET /hub/machines`（自己名下的机器）、`PATCH /hub/bindings/:指纹`（改名）、`DELETE /hub/bindings/:指纹`、`GET /hub/health`（免登录） |
| 页面 `/hub` | `hub/web-pages.ts` | **Hub**。不是接口，是一页：不论绑没绑、本机在不在线，都发 Hub 自带的那份前端（我的账号、用户），离线时也能解绑、拿新绑定码（hub.md 第 8 节） |
| 新增 `POST /_hub/bind`、`POST /_hub/bind/preview`、`POST /_hub/unbind`（`/api` 之外） | `hub/routes.ts` | **Hub**。本机连接器先拿码问「会绑到谁、管理员是谁」（写告知用，码不作废），再交码 + 机器签名换绑定，点「断开并解绑」或撤回一次没记下的绑定时用这台机器的私钥签名、只撤那一个绑定号并留墓碑、之后带这一号的绑定一律拒（hub.md 6.1）；身份闸按页面路径放过，凭据在路由里验 |
| 新增 `POST /hub/web-builds`（本机设置上传自编译前端，hub.md 5.5） | — | **Hub**。只认 `Authorization: Bearer <管理员个人密钥>`，不认 cookie 会话、不认机器签名；先验密钥再收包体 |
| 新增 `GET /hub/program`、`POST /hub/program/update`（在网页上更新 Hub 程序，hub.md 10.6） | `hub/program-update.ts` | **Hub**。只有管理员 |
| 新增 `GET /hub/push`、`POST /hub/push/devices`、`DELETE /hub/push/devices/:id`、`POST /hub/push/devices/:id/test`（手机登记推送、发测试，hub.md 17.3） | `hub/push/routes.ts` | **Hub**。登录的人只管自己的手机，电脑不在线也能用 |
| 新增 `GET/PUT/DELETE /hub/push/key`（苹果的推送密钥，hub.md 17.2） | `hub/push/routes.ts` | **Hub**。只有管理员，私钥只进不出 |
| 新增 `POST /_hub/notify`（`/api` 之外，本机把系统通知交给 Hub，hub.md 17.1） | `hub/push/intake.ts` | **Hub**。凭据是绑定时的机器签名，发给谁只看这台机器绑在谁名下 |
| 真人动作凭据 | — | 不新开接口。Hub 发页面前，自己经隧道取本机的页面文档 `GET /`，只读出凭据那个 `<meta>`（hub.md 3.4）。这是 Hub 发起的内部请求，浏览器对本机非 `/api` 路径的请求仍一律不转发 |

### 项目与任务数据（全部转发）

| 分组 | 文件 |
|---|---|
| 项目 | `project-routes.ts`（12）、`project-clone.ts`、`project-git-routes.ts`（5 + 4 条按变量注册的）、`git-workbench/routes.ts`（5）、`project-avatar.ts`、`prerequisite-routes.ts`、`preview-assist-routes.ts`、`project-order.ts` |
| 任务 | `task-routes.ts`、`task-read-routes.ts`、`task-run-routes.ts`（16）、`task-session-routes.ts`、`task-branch-routes.ts`、`task-accept-routes.ts`、`task-accept-pending.ts`、`accept-gate-routes.ts`、`task-diff-routes.ts`、`scm-routes.ts`（2 + 6）、`file-routes.ts`（除下文「本机屏幕」那几条）、`task-page.ts`、`review.ts`、`verify-override.ts`、`task-stage.ts`、`free-workflow-routes.ts`、`free-workflow-preview.ts`、`task-memos.ts`、`user-messages.ts`、`task-question-routes.ts`、`task-steer.ts`、`task-retry-turn.ts`、`task-archive-routes.ts`、`task-delete-routes.ts`、`task-schedule-routes.ts`、`task-worktree-move-routes.ts`、`turn-reclaim-routes.ts`、`dispatch-suggestion-routes.ts`、`dispatch-hold-routes.ts`、`duet/gate-route.ts`、`page-annotation-routes.ts`、`preview-routes.ts`、`task-runtime-routes.ts`、`task-reads.ts` |
| 其余数据 | `group-routes.ts` 和 `routes.ts` 里的 `/groups*`、`queues.ts`、`workflows.ts`、`team-presets.ts`、`reviewer-profiles.ts`、`agent-routes.ts`、`model-routes.ts`、`skill-routes.ts`、`/llm-providers*` 的增删改查（`routes.ts:449-560`）、`provider-test.ts`、`notes.ts`、`upload-routes.ts`、`resource-roots.ts`（附件和证据在本机的哪个目录：`/auth/state` 由 Hub 答，前端改问它）、`chat/routes.ts`、`chat/side-routes.ts`、`bot/*`、`retro/routes.ts`、`/search`、`/search/stream`、`cleanup-debt-routes.ts`、`accept-memory.ts`、`monitor-routes.ts`（除 `/hooks/claude-monitor`） |
| 浏览本机目录（加项目用） | `fs-browse.ts:65,82,111` `/fs/browse{,/root,/mkdir}`。本机可以对 Hub 来源关掉（hub.md 6.4） |
| 事件流 | `/events`（`routes.ts:588`，SSE） |
| 飞书设置 | `im/routes.ts` `/im/feishu/*`（每人用自己的企业自建应用，Hub 不碰飞书，hub.md 第 7 节） |
| 诊断 | `runtime-log/routes.ts`（导出是 attachment） |
| 健康 | `/health`（`routes.ts:132`）。经 Hub 时登录后转发给本机，挑哪一台同「转发」；Hub 自己的健康检查是 `/hub/health` |

### 转发·默认关

| 路由 | 文件 |
|---|---|
| 终端 `/projects/:projectId/terminal/sessions*`（SSE + POST 输入） | `terminal-routes.ts`、`terminal-event-stream.ts` |
| 常用命令 `/projects/:pid/commands/:cid/{start,stop,restart}`、`/terminal-commands`、`terminal-abandon` | `terminal-commands.ts`、`terminal-abandon.ts` |
| CUA 的状态和强杀 | `task-run-routes.ts:470,480` |

### 不提供

| 路由 | 文件 | 原因 |
|---|---|---|
| `/open-local` | `local-open-routes.ts:104` | 在本机屏幕上打开文件 |
| `/host/pick-directory` | `dir-picker.ts:346` | 在本机屏幕上弹原生对话框 |
| `/tasks/:id/file/{openers,reveal,open-in-ide,open}`、`/ides` | `file-routes.ts:170-277` | 同上 |
| `/navi-mcp/host-setup`（及旧名 `/ash-mcp/host-setup`） | `host-navi-mcp-routes.ts:13` | 改本机 CLI 的配置，要求本机直连 |
| `/host` | `routes.ts:198` | 宿主机信息 |
| `/restart-impact`、`/restart-freeze`、`/runtime-handover` | `routes.ts:168`、`restart-freeze.ts`、`runtime-handover-routes.ts` | 宿主机维护 |
| `/handoff/*`、`/handoff/proxy/*`、`/tasks/:id/remote-*` | `handoff-routes.ts`、`handoff-remote.ts` | 本机之间的接力，靠机器签名，不经 Hub |
| `/llm-providers/:id/{convert,context-1m}/v1/*` | `openai-converter/proxy.ts`、`anthropic-context-1m.ts` | 本机 CLI 子进程调用的中继 |
| `/hooks/claude-monitor` | `monitor-routes.ts` | agent 钩子 |
| `/tasks/:id/preview/open/:serviceId`（302 跳到 `/preview/…`） | `preview-access.ts` | 有条件转发：Hub 配了预览域名才转，随请求带上它，并把 302 改到预览域名；没配时 Hub 回 403，本机对没带它的 Hub 来源回 409（hub.md 13.1） |

### `/api` 之外

| 路径 | 分流 |
|---|---|
| `/`、`/_hub/web/*`、`/assets/*`，以及其余 SPA 路径 | **Hub 的产物仓库** |
| `/preview/*`（HTTP 和 WebSocket 升级，`preview-proxy.ts:233,358`） | 主域名不提供；放在固定的 `preview.<域名>` 上，按 token 归到本机（hub.md 第 13 节） |
| `/mobile`、`/mobile/app/*` | 第一期不提供 |
| `/review/*` | 不提供 |
| `/_hub/tunnel`、`/_hub/tunnel-ws` | **Hub**，本机拨入的隧道 |

### 本机新增的 Hub 相关路由（hub.md 5.5、6）

| 路由 | 谁能调 |
|---|---|
| `GET /hub/identity`、`POST /hub/status` | **只认 Hub 来源**：Hub 经隧道取本机当前的版本和指纹、告诉本机「Hub 上有没有这份前端」 |
| `POST /hub/upload-web`、`GET /hub/export-web` | **只认本机直连**，Hub 来源永不可用：本机设置里的上传（带管理员密钥）和导出前端包 |
| `GET/POST/PATCH/DELETE /hub/connection`、`POST /hub/connection/preview`、`POST /hub/connection/feishu-link`、`GET /hub/audit` | Hub 来源永不可用：本机设置 → Hub 的连接状态、绑定前预览、绑定、权限开关、断开并解绑、飞书深链那一问、经 Hub 的操作记录。预览和绑定只认本机直连；收紧不挑本机上的来源，放宽（打开开关）只认本机直连 |

## 3. 返回 HTML、JS、SVG 或任意内容的路由

| 路由 | 位置 | 本机现状（类型 / CD / nosniff / CSP） | 经 Hub |
|---|---|---|---|
| `ALL /preview/:task/:token48/:svc/*` | `preview-proxy.ts:233` | 上游自己的类型，HTML/JS/CSS 会被改写；**nosniff 有**；**CSP sandbox allow-scripts…** 有；去掉上游的 CSP、XFO 和 Set-Cookie | 主域名不提供。预览域名上 CSP 由 Hub 整条换掉，Set-Cookie 只放认领那一个（hub.md 13.4、13.5） |
| `/tasks/:id/page/:token/*` | `task-page.ts:307` | 按扩展名（含 html、js、svg）；nosniff 有；CSP `sandbox allow-scripts allow-forms allow-popups allow-modals` | 原样（本机已 sandbox，Hub 那道闸放行）。页面引用的样式、脚本、图片、字体凭地址里的令牌免登录，其余照旧要登录（`hub/page-host.ts`，hub.md 3.5） |
| `/tasks/:id/file/raw` | `file-routes.ts:116-145`、`file-browser.ts:28-38` | 按扩展名，**SVG 内联**；CD 为 inline，带 `download=1` 时为 attachment；**没有 nosniff，没有 CSP** | Hub：SVG 只能下载，位图、PDF 和音视频内联。本机：补 CSP 和 nosniff（hub.md 3.3） |
| `/uploads/:file` | `upload-routes.ts:112-123` | 同上，**SVG 内联**，没有 nosniff 和 CSP | 同上 |
| `/projects/:id/avatar-image` | `project-avatar.ts:132-158` | svg/png/…；nosniff 有；CSP `default-src 'none'; style-src 'unsafe-inline'; sandbox` | 原样 |
| `/tasks/:id/review/file`、`/tasks/:id/free-workflow/review-file` | `review.ts:430`、`free-workflow-routes.ts:239` | 图片、纯文本、md、json；nosniff 有 | 原样 |
| `/tasks/:id/runtime/browser/frame` | `task-runtime-routes.ts:59` | png | 原样 |
| `/sessions/:id/output`、`/tasks/:id/accept-gate/log` | `task-session-routes.ts:188`、`accept-gate-routes.ts:39` | text/plain | 原样（加 nosniff 和 sandbox） |
| `/runtime-log/export` | `runtime-log/routes.ts:77` | json，attachment | 原样 |
| `/llm-providers/:id/{convert,context-1m}/v1/*` | `openai-converter/proxy.ts`、`anthropic-context-1m.ts` | 上游的类型或 SSE | 不提供 |
| `/review/*` | `review-videos.ts:19-72` | 目录列表 HTML，**文件名没转义**；mp4 | 不提供 |
| `/open-local` | `local-open-routes.ts:104` | HTML（路径已转义） | 不提供 |
| `/mobile`、`/mobile/app/*` | `main.ts:549,592` | 内联 HTML、静态 JS | 第一期不提供 |
| `/*` | `main.ts:560-611` | `web/dist`，`index.html` 里盖凭据 | Hub 的产物仓库 |

本机现在**没有全局的安全响应头**：没有 CSP、XFO、HSTS，也没有全局 nosniff。经 Hub 时由 Hub 那道闸统一兜住（hub.md 第 3 节），本机自己 3.3 那几处另修。

## 4. 流式与升级

| 端点 | 位置 | 经 Hub |
|---|---|---|
| `/events`（SSE，15 秒一次 ping） | `routes.ts:588` | 转发。原型实测逐条到达，浏览器断开后本机订阅释放 |
| `/search/stream`（ndjson） | `routes.ts:254` | 转发 |
| `/chats/:roomId/events`（SSE） | `chat/routes.ts:84` | 转发 |
| 终端 SSE `/projects/:pid/terminal/sessions/:sid/events` | `terminal-routes.ts:49` | 转发·默认关 |
| LLM 中继的 SSE | `openai-converter/proxy.ts:86` | 不提供 |
| `/preview/*` 的 WebSocket（全站唯一的 upgrade 处理） | `preview-proxy-upgrade.ts` | 只在预览域名上，经隧道的扩展 CONNECT（hub.md 13.6） |
