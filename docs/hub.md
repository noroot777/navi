# Navi Hub 设计稿

2026-12-21 起草（任务 4bh_6RZCQlZ1），**同日用户逐条拍板**，拍板记录在第 15 节，不做的和只记待办的在第 16 节。照 [bots.md](bots.md) 的做法按第 14 节拆实现任务。文中写「定为」的是用户已经定下的；还写「提议」的是没单列出来拍板的细节，照提议实现，实现时有异议再提。

- 原型：`hub/proto/`。它只是验证用的独立小程序，不接 server 主流程，**不会发布**；正式实现做进 Navi 的 server。在 Linux 容器里的验证记录：`hub/proto/test/last-run.txt`
- 模板：`hub/templates/nginx-navi.conf`、`hub/templates/navi.service`
- 路由盘点表和接口分流表：[hub-routes.md](hub-routes.md)

## 0. 结论

- **隧道可行。** 本机经 443 拨出一条长连接，穿过 nginx 后在上面跑「反向 HTTP/2」（Hub 当客户端，本机当服务端）。在 Linux 上实测：
  - 普通请求、20MB 上传、SSE 长流（逐条到达，延迟 2ms）、100 个并发请求都能过；
  - 中间层只放行 WebSocket 时，自动退到 WebSocket；
  - 掉线后能自动恢复：nginx 或 Hub 重启约 2 秒，网络切换和睡眠唤醒都在 0.5 秒内；
  - 本机掉线后，有人在用时 Hub 约 6 秒标出「不在线」，没人在用时最长 25 秒；
  - 解绑后，已经连着的隧道当场失效；
  - 空闲近 2 分钟没有断。
- **按版本发前端可行。** 本机在握手时报出自己那份前端的内容指纹，Hub 只从自己的产物仓库里取同一份发给浏览器，从不向本机取代码。实测覆盖了这几种情况：
  - 本机升级到新的官方版本，Hub 自动从发布地址下载，约 0.3 秒后改发新版本；
  - 发布地址连不上时，提示页如实说明，并给出离线导入命令；
  - 开发版只有管理员导入后才能用；
  - 被改过的包、没签名的包都会被拒收。
- **要改的现有代码比预想的多三处：**
  1. 前端和 `/api/health` 原先都没有版本号（已补上，见 5.1）；
  2. server 启动时会顶层加载 node-pty，没有它就起不来；
  3. 上传文件和工作区原样查看会把 SVG 按同源页面内联返回。这一处**不依赖 Hub，现在就是一个可利用的 XSS**，建议单独先修（见 3.3）。
- **用户的补充问题：GitHub 打包加 Linux 版本吗？** 要加，加的是 **Navi 的 Linux 服务器版**（`navi-<版本>-linux-x64/arm64.tar.gz`），不是 Linux 桌面版。包里就是 Navi 本身；Hub 只是装好后 `navi hub init` 时的一种设置，不是单独的程序。见第 10、11 节。

## 1. 目标与约束（已定）

在一台有公网 IP 和域名、只有 SSH 的 Linux 服务器上，部署一份多人模式的 Navi，称为 Hub。几个互相信任的用户登录自己的账号后，在任何网络下用手机或浏览器操作**各自本机**的 Navi。

- 本机 Navi 仍是任务、代码、会话和 agent 进程的唯一所有者。Hub 不存这些数据，也不跑 agent。
- 用户除了 Navi 什么都不用装，不碰网络配置。
- 服务器已有 nginx，不引入 Caddy。只用一个域名、一张证书、443 一个端口。
- 加一个用户只需在 Hub 里建账号，不动 nginx、DNS、证书和防火墙。

## 2. 形态：多人模式下的一个子选项

### 2.1 「大家在哪干活」

多人模式再分一层：

| | 在这台服务器上 | 在各自电脑上，这台只当入口（Hub） |
|---|---|---|
| 账号、邀请链接、个人密钥登录、停用/恢复/重置密钥 | 现有实现 | **原样复用**（`auth/store.ts`、`routes.ts`、`user-routes.ts`） |
| 建用户时填目录名、git 信息 | 要 | 不要 |
| 服务器装 agent CLI、git、终端 | 要 | 不要 |
| 项目、任务等接口 | 读 Hub 自己的库 | 整段转给当前登录用户的本机 |
| 项目成员、项目邀请（跨用户共享） | 有 | 不提供 |
| 新增 | — | 本机绑定、在线状态、前端产物仓库 |

**定为**：`app_settings` 里 `instanceMode` 仍是 `"multi"`，另加 `workplace: "server" | "local"`。这样所有「是不是多人」的闸照旧成立，只有转发与否看新字段。

### 2.2 接口怎么分

原则：**账号和入口归 Hub，其余全部属于本机**。逐条见 [hub-routes.md](hub-routes.md)，归纳如下：

- **Hub 自己处理**
  - 登录和会话：`/api/auth/{state,login,logout,rotate-key,claim/*,recovery-hint}`
  - 账号管理：`/api/users*`
  - Hub 自己的接口：`/api/hub/*`，包括绑定码、绑定列表、在线状态、前端产物、Hub 设置和健康检查
  - 页面代码：`/`、`/assets/*`
- **转给本机**：其余 `/api/*`，包括项目、任务、会话、事件流、搜索、Bot、回顾、随手记、上传、飞书设置、个人 CLI 设置。
- **经 Hub 不提供**
  - 本机自己的配对和访问密钥：`/api/auth/pair*`、`/api/remote-access*`
  - 机器之间的接力：`/api/handoff/*`
  - 本机 CLI 子进程调用的接口：LLM 中继 `/api/llm-providers/:id/(convert|context-1m)/*`、agent 钩子 `/api/hooks/claude-monitor`
  - 「在本机屏幕上打开东西」的接口：`/api/open-local`、`/api/host/pick-directory`、`/api/tasks/:id/file/{open,reveal,open-in-ide,locate,openers}`、`/api/ides`、`/api/navi-mcp/host-setup`
  - 宿主机维护：`/api/restart-*`、`/api/runtime-handover`
  - 项目成员和项目邀请
  - 预览：`/preview/*`（第一期）
  - `/mobile*`、`/review/*`
- **转给本机、但本机默认对 Hub 来源关闭**：终端 `/api/projects/:pid/terminal/*` 和常用命令的启停（见 6.4）。

挡人的权威在**本机**：Hub 那份名单只是为了给出清楚的报错。本机对「经 Hub 来的请求」有自己的路由分类，见 6.2。

### 2.3 混用：不做

一个实例要么全是「在服务器上干活」，要么全是 Hub。同一个实例里有人在服务器上干活、有人在自己电脑上干活，**不做**，第二期也不做（用户 2026-12-21 拍板）。原因是它会撞上这些问题，每一条都要单独设计，换来的只是少开一台实例：

1. **同一个项目没法跨两种人共享。** 项目数据一份在服务器库里、一份在某人本机。项目成员和项目邀请只能在「服务器上」那一群人之间用，界面还要能区分「这个人的项目在哪」。
2. **同一个域名下发两套版本的前端。** 「服务器上」的人拿服务器那一版，「本机」的人拿各自本机的版本，同一个浏览器换账号登录要整页重载。
3. **事件流和搜索分属两边。** Bot 的「全部可见项目」、工作回顾这类跨项目的东西，不能同时覆盖两边。
4. **服务器又得装 agent CLI、git、终端。** Linux 服务器版轻量部署（第 10 节）的好处丢掉一半。
5. **账号字段要按人区分必填项。** 目录名和 git 信息只有「服务器上」的人要填；一个人换类时，原来的项目留在原处，不会跟着走。

**只保留一个接口**：转发判据写成「**这个账号绑没绑本机**」，而不是「实例是不是 Hub」。代价为零，真要做混用时代码路径不用重写。

### 2.4 已有的多人实例能不能改成 Hub

按 `server/src/auth/mode.ts` 的口径（「只允许往前、不允许把数据丢在半路」），**定为**：

| 从 | 到 Hub | 理由 |
|---|---|---|
| 未设置（`""`） | 允许，走 `navi hub init`（10.3） | 全新服务器的正常路径 |
| 自用（`single`） | **不提供** | 自用实例里有机主的项目和任务，改成 Hub 后它们没人能访问 |
| 多人、在服务器上 | **库里没有任何项目时允许**，有项目就拒绝并说明原因 | 账号可以原样留下；但项目数据 Hub 不再提供，会变成孤儿 |
| Hub → 多人、在服务器上 | 第一期不提供 | 要给每个账号补填目录名和 git 信息，还要装 CLI。和「多人转不回自用」同理，留到真有需要时再做 |

- 桌面版仍固定自用：`SINGLE_ONLY` 下转 Hub 一律拒绝，转多人本来也拒绝。
- 桌面版作为**本机**连 Hub 不受影响：隧道是拨出的，见 6.3。

**已实现（第 14 节第 4 条）**：判据是 `server/src/auth/workplace.ts` 的纯函数，写入在 `server/src/hub/init.ts`，入口只有 `navi hub init`。实现时补定的几处：

- 「多人、在服务器上」改成 Hub 时，账号原样留下；`--admin` 写的是已有管理员就沿用他，手上的密钥照旧能用，不另发链接。写的是已有的普通成员就拒绝，不顺手提权。
- 已经是 Hub、且有能登录的管理员时，再跑 `init` 一律拒绝，指路 `invite` / `reset-admin`。只有「init 崩在半路、管理员还没领密钥」时允许重跑补完（同首启向导的补做）。
- **网页向导不能建 Hub**。装配在启动时按库里的 `workplace` 定（`assembly.ts`）。在跑着的服务里把实例改成 Hub，会留下一个 work 装配在服务 Hub 的库。所以 Hub 只经命令行建。10.3 的 ssh -L 网页向导只用来建原有的两种模式。
- **`init` 要求服务停着**。跑着的服务缓存着模式、按启动时的模式装配：一个空的多人实例在跑着时改成 Hub，旧服务照旧收「建项目」，重启成 Hub 后这些项目再也打不开（第 1 轮审查实测）。所以 `init` 拿离线维护那把锁（`server/src/maintenance-lock.ts`，服务启动也认它）：服务在线就拒，并指路 `systemctl stop navi`；拿着锁时服务起不来，两个 `init` 也不会同时进来。判据和写入都在锁里。
- 同名管理员已被停用时，`init` 不沿用他（有密钥不等于登录得进来），拒绝并指路 `navi hub reset-admin <名字>`。

## 3. 核心规则：浏览器里只跑 Hub 提供的代码，本机 Navi 只回数据

假设 Hub 把各人本机输出的页面原样转发到同一个域名下：甲的本机返回一段脚本，这段脚本就能在乙的浏览器里，以同一个网站的身份、用乙的登录态做事。所以：

1. **页面代码（`/`、`/assets/*`）只从 Hub 自己的产物仓库出**（第 5 节）。Hub 从不转发本机的非 `/api` 路径。
2. **本机回的一切都当数据。** Hub 在转发出口统一加一道闸（原型 `hub/proto/hub-tunnel.mjs` 的 `guardResponseHeaders`）：
   - 一律加 `X-Content-Type-Options: nosniff`；去掉 `Set-Cookie`，本机不能往 Hub 的域名上种 cookie。
   - 一律加 `Content-Security-Policy: sandbox; default-src 'none'; …`。这条对 `fetch` / `EventSource` 读 JSON 和 SSE 没有任何影响，但任何被浏览器当成文档打开的响应都会落进不透明源，脚本跑不起来。
   - 类型不在安全名单里的，一律加 `Content-Disposition: attachment`，只能下载。安全名单是：JSON、ndjson、SSE、纯文本、位图、音视频、PDF。SVG、HTML、XML、JS 都不在名单里。`<img src>` 引用不受影响，浏览器对子资源会忽略 `Content-Disposition`。
   - **唯一的例外**：本机自己已经给了 `sandbox`、而且没有 `allow-same-origin` 的文档，原样放行。agent 产出的 HTML 页（`/api/tasks/:id/page/:token/*`）就属于这一类，它本来就设计成在不透明源里跑。
3. **浏览器发出的凭证不转给本机。** `cookie`、`authorization`、`x-forwarded-*`、伪造的 `x-navi-hub-*` 一律去掉。本机只认「这条隧道绑的是谁」。

于是**不需要按子域名或端口分人**，一个域名、一张证书就够。

### 3.1 本身就是网页的内容：逐条处理

完整盘点见 [hub-routes.md](hub-routes.md) §3。处理方式：

| 路由 | 现状 | 经 Hub 时 |
|---|---|---|
| 预览代理 `/preview/*`（含 WebSocket） | 在 `/api` 外、在登录闸之前，靠 token 鉴权；本机已经加了 CSP `sandbox allow-scripts …` | **第一期不提供。** `/api/tasks/:id/preview/open/*` 经 Hub 来时，本机回 409「经 Hub 访问时不提供预览」，界面把预览入口藏起来。第二期放到一个**固定的** `preview.<域名>`，见 13 节 |
| agent 产出的 HTML 页 `/api/tasks/:id/page/:token/*` | CSP `sandbox allow-scripts …`、nosniff | 原样转发（符合上面那条例外） |
| 工作区文件原样查看 `/api/tasks/:id/file/raw` | 按扩展名返回，**SVG 内联、没有 CSP、没有 nosniff** | 位图、PDF 和音视频内联；SVG 及其余类型只能下载。本机也要修，见 3.3 |
| 上传和附件 `/api/uploads/:file` | 同上，SVG 内联 | 同上 |
| 项目头像 `/api/projects/:id/avatar-image` | 已有 `sandbox` 和 nosniff | 原样（`<img>` 引用） |
| 审查证据 `review/file`、`free-workflow/review-file` | 已有 nosniff，不含 html/svg | 原样 |
| 浏览器截图 `runtime/browser/frame` | png | 原样 |
| 会话输出、门禁日志 | text/plain | 原样，加 nosniff 和 sandbox |
| 运行日志导出 | json、attachment | 原样 |
| LLM 中继 | 本机 CLI 子进程调用 | 不提供 |
| `/review/*` | 目录列表里文件名没转义 | 不提供（本机那边见 3.3） |
| `/api/open-local` | 返回 HTML 页面 | 不提供 |
| `/mobile`、`/mobile/app/*` | 静态 HTML 和 JS | 第一期不提供；手机直接用 Hub 的网页，或用手机 app 登录 Hub（6.5） |
| `/*`（SPA 的 HTML 和 JS） | 本机的 `web/dist` | **Hub 的产物仓库** |

### 3.2 前端是否一律把本机数据当不可信输入

核查结果：**大体是。** agent 输出的 markdown、标题、文件名、文件内容和 diff 都以 React 文本渲染。

- 唯一的 `dangerouslySetInnerHTML` 只喂打包进来的图标。
- 没有 `innerHTML`、`eval`、`rehype-raw`、mermaid 或 KaTeX。
- agent 产出页和预览的 iframe 都带 `sandbox`，且没有 `allow-same-origin`。

经 Hub 后还要补的几处（都是小改，列进第一期）：

1. `web/src/free-workflow/useFreeWorkflowActions.tsx:182`：`window.open(本机给的 URL)` 不查协议。要改成只放行 http(s)。
2. `web/src/workspace/ProjectTerminal.tsx:106`：xterm 没设 `linkHandler`，用的是内置的 OSC 8 处理。终端里打印一条 `javascript:` 链接，确认后就会在本站执行。要设 `linkHandler`，只放行 http(s)，并去掉原生 `confirm()`。
3. `web/src/components/MarkdownBody.tsx:317`：图片 `src` 不清洗，外链图片照常加载，会暴露看的人的 IP。经 Hub 时由 Hub 页面的 CSP `img-src` 控制，提议放行 `'self' data: blob: https:`，保持现有行为，只挡掉 `http:` 明文。
4. PDF 的 iframe（`web/src/files/FileViewer.tsx:92`）没有 `sandbox`。浏览器自带的 PDF 查看器碰不到页面，风险低，但应补上 `sandbox` 属性。

### 3.3 顺带发现、与 Hub 无关、建议单独先修的问题

1. **同源 SVG 的存储型 XSS（现在就存在）。** `/api/uploads/:file`（`server/src/upload-routes.ts:33,115`）和 `/api/tasks/:id/file/raw`（`server/src/file-browser.ts:32`、`file-routes.ts:133`）把 `.svg` 按 `image/svg+xml` 内联返回，没有 CSP，也没有 nosniff。agent（比如被提示词注入）写一个 SVG 并给出链接，用户在新标签打开，里面的脚本就以 Navi 的身份运行。修法和项目头像那条一样：加 `Content-Security-Policy: sandbox; default-src 'none'; style-src 'unsafe-inline'` 和 nosniff。
2. **`/api/open-local` 接受 GET，跨站判据只管写方法。** 别的网站可能用一个指向本机端口的链接或图片，让系统默认程序打开项目里的文件（`server/src/local-open-routes.ts:104`、`auth/middleware.ts:307`）。审查时没完全核实，值得单独查一次。
3. **`/review/*` 的目录列表把文件名直接插进 HTML**（`server/src/review-videos.ts:34`），没有转义。

### 3.4 两处要配合「页面不由本机出」的现有机制

- **真人动作凭据**（`human-action-token`）现在是本机在交出页面文档那一刻，把它盖进 `index.html` 的 `<meta>`（`server/src/auth/human-action-token.ts` 的 `stampHumanActionToken`）。那个文件刻意**不开「领凭据」的 JSON 接口**：开了就等于省掉「先拿到页面文档」这一步。所以经 Hub 时不新开接口，照 vite 开发服务器已有的做法（`web/vite/page-token.ts`）把凭据「搬过来」：
  - Hub 发 `index.html` 前，经隧道以 Hub 来源向本机取一份**页面文档**（`GET /`，本机的 `serveSpa` 照常盖一份新凭据）；
  - 只读出那个 `<meta name="navi-human-action-token">` 的 `content`，文档里其余内容一律丢掉——那是本机的代码，Hub 不用；
  - 按 HTML 属性转义后，盖进 Hub 自己那份 `index.html`。插进去的是数据，不是代码，前端一行不用改。
  - **不在 Hub 里另写一份凭据格式的正则。** 现在的凭据形如 `<启动前缀>.<base64url>`，带点号，自己写一份迟早和发凭据的那一处对不上。读 meta 的那段逻辑从 `web/vite/page-token.ts` 挪进 `shared`，vite 插件和 Hub 共用一份；只要能读出来就照转，格式对不对由本机消费凭据时判定。
  - 取不到就什么都不盖，照 vite 插件的口径：用户按那几个真人专属开关时会如实 403，而不是拿一份编出来的凭据。
  - 这是 Hub 自己在服务端发起的内部请求，不是把本机的页面转给浏览器。浏览器对本机非 `/api` 路径的请求，Hub 一律不转发。
- **Hub 页面的 CSP。** `web/index.html` 里有 3 段内联脚本。Hub 导入产物时算出它们的 sha256，发页面时把这几个 hash 写进 `script-src`。完整一条是：`default-src 'self'; script-src 'self' 'sha256-…'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https:; connect-src 'self'; frame-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`。

**已实现（第 14 节第 5 条）**：两道闸在 `server/src/hub/forward.ts`（`forwardableRequestHeaders`、`guardResponseHeaders`），分流在 `hub/route-split.ts`，发页面、CSP 和凭据在 `hub/web-pages.ts`，读 meta 的那段在 `shared/src/page-meta.ts`（vite 插件和 Hub 共用）。回归 `test:hub-tunnel`、`test:hub-web-pages`。实现时补定的几处：

- 「转不转」按**这个账号有没有绑本机**判：没绑的 `/api/*` 回 503 `{ hubOffline: true, bound: false }`，说清去哪绑；Hub 自己的接口（`/api/hub/*`、账号）路由没认领的回 404，不转；hub-routes.md 里「经 Hub 不提供」的回 403 并写明原因。
- 请求那道闸除了上面那几样，还去掉 hop-by-hop 头和本机内部用的几种凭证头（回合凭证、来源任务、方向令牌、宿主令牌、实例和设置令牌，新旧两代名字都去）。真人动作凭据头照转，本机拿它核对。
- 没登录、或者登录了还没绑本机的人，看到的是 **Hub 自带的那份前端**（随 Hub 安装的 `web/dist`，启动时收进产物仓库、来源记为「随 Hub 安装」），登录页和「绑定本机」在里面。源码检出没构建过前端时，是一页说明怎么构建。启动时没收进来（还没构建、正在重新构建、仓库锁一直被占着）不固定成「没有」，每 30 秒再试一次，收到就换成登录页，不用重启。
- PDF 照「一律」加了 `sandbox`。有的浏览器在 sandbox 文档里不渲染内置的 PDF 查看器，那时只能下载；第 7 条前端在真浏览器里核一遍，真不行再定是不是给 PDF 开例外。
- 借来的凭据不另卡格式，照上面那条按属性转义后盖进去（回归钉了一个带 `<`、`&` 的值）。读 meta 遇到值里有 `>` 会读不出来，那就当没取到，不盖。
- **「本机自己已经给了 sandbox」照浏览器的 CSP 语法认**（`forward.ts` 的 `opaqueBySandbox`，审查第 1 轮发现）：逗号分开的是几份各自生效的策略，分号分开的是指令，指令名是第一个空白之前那一段、不分大小写，同一份策略里同名指令只认第一条。至少要有一条名字**恰好**是 `sandbox` 的指令，而且哪一份策略的 sandbox 都不带 `allow-same-origin`。原先按「文字里有 sandbox 这个词」认，`sandbox-foo` 这种浏览器不认的指令也会被当成已经隔离，本机的页面就以 Hub 的源跑起来、读得到登录态。认不准就套 Hub 自己的策略。原型 `hub/proto/hub-tunnel.mjs` 里还是旧判据，别照抄回来。

## 4. 隧道

### 4.1 协议

```
本机 ──TLS:443──▶ nginx ──HTTP/1.1──▶ Hub(127.0.0.1:4317)
  GET /_hub/tunnel   Upgrade: navi-tunnel/1        （首选）
  GET /_hub/tunnel-ws Upgrade: websocket            （退路）
  头里带：x-navi-machine(公钥) x-navi-ts x-navi-nonce x-navi-sig x-navi-version x-navi-web-hash
◀── 101 Switching Protocols
此后这条连接上：Hub = HTTP/2 客户端（http2.connect + createConnection）
               本机 = HTTP/2 服务端（http2server.emit('connection', stream)）
```

- **握手签名**：`navi-hub-tunnel-v1\n<Hub 公网主机名>\n<ts>\n<nonce>\n<version>\n<webHash>`，用本机的 ed25519 私钥签。
  - Hub 核对三件事：公钥指纹已绑定到某个启用中的账号；时间在 ±120 秒内；nonce 没用过。
  - 签名里放的是 **Hub 自己配置的公网主机名**，不是请求的 `Host`。`Host` 由前面的反代决定，不可信。这样一份握手签名拿不到别的 Hub 去重放。
  - 版本号和指纹先卡形状（`^[0-9A-Za-z.+-]{1,64}$`、64 位 hex）再用，因为它们会进提示页和产物查找。
- **为什么是反向 HTTP/2**：一条连接上可以多路复用，普通请求、SSE 长流和大文件上传互不阻塞；流量控制、取消（浏览器关页面就 `RST_STREAM`，本机那头的 SSE 订阅随之释放，实测确认）和 ping 都是现成的。
- **退到 WebSocket**：升级被中间层吃掉时（Hub 对非升级的 `/_hub/tunnel` 回 426），或者对端回了别的状态码（401 除外），本机改走 `/_hub/tunnel-ws`。之后在这个进程里一直用 WebSocket。WebSocket 分帧见 `hub/proto/ws.mjs`，约 100 行。
- **两个必须注意的坑（原型里踩到、已修，正式实现照抄）**：
  1. 本机拿到的是 TLSSocket，它和 nginx 之间协商的 ALPN 是 `http/1.1`。直接交给 http2 server，会被当成「对端不会 h2」当场销毁（Node 的 `connectionListener → unknownProtocol`）。要包一层普通的 Duplex（`plainDuplex`）。
  2. `http.Server` 交出来的升级 socket 是 `allowHalfOpen`：对端发 FIN 后它不会自己关，HTTP/2 会话就一直以为还连着。收到 `end` 要当场销毁。

### 4.2 存活、重连与恢复

- **心跳**：两头各自每 15 秒发一次 HTTP/2 PING，10 秒没回就判断连接已死。TCP keepalive 是分钟级，有的中间盒也穿不过，所以不靠它。
- **用的时候先探一下（Hub 侧）**：有请求要走这条隧道（转发 `/api`、看在线状态、打开页面）、而它已经 5 秒没回过话时，立刻用 3 秒超时探一次。本机睡着或换了网时，浏览器不用对着半死的连接干等一整轮心跳。
  - **有人在用时**：实测 Hub 标出离线的时间从 23.7 秒降到约 6 秒。
  - **没人在用时**：只靠心跳，最长 25 秒（间隔 15 + 超时 10）。没人看就没人等，这个上限够用。
- **撤销作用到活着的连接（Hub 侧）**：绑定只在握手时查一次是不够的——解绑、换绑（换电脑，或同一台机器改绑到别的账号）、停用账号都发生在连接建立之后。Hub 每次取用隧道都复核「这台机器的指纹此刻仍绑在这个账号上、账号仍启用」，不成立就当场断开；另外每 2 秒整体复核一次，管理命令在另一个进程里解绑时，没人访问也会及时断开。这条不变量放在取用隧道那一层，不靠每条撤销路径记得顺手关连接。
- **退避加网卡变化（本机侧）**：重连间隔从 0.5 秒起翻倍，最长 10 秒，加 ±20% 抖动，免得 Hub 重启后所有本机同一刻涌上来。等待期间网卡地址一变就提前醒来重拨。实测网络切换后的恢复时间从 8.2 秒降到 0.3 秒。正式实现里，桌面版可以换成系统的网络变化通知。
- **睡眠检测（本机侧）**：每 2 秒看一次墙钟，一次跳过 10 秒以上就判断机器刚睡醒，立刻用 3 秒超时探一次。要用墙钟（`Date.now()`）：Linux 和 macOS 的单调时钟在挂起期间都不走，靠定时器迟到判断不出来。
- **新的顶掉旧的**：同一个账号新连上来，Hub 关掉旧会话。旧会话多半是网络切换后半死的那条。

**Hub 一侧已实现（第 14 节第 5 条）**：接入、心跳、用前探活、撤销在 `server/src/hub/tunnel-registry.ts`，WebSocket 分帧和 `plainDuplex` 在 `hub/ws-frames.ts`，两个坑照抄了。拨号那一下（签名、升级、交给 HTTP/2 server）在 `hub/tunnel-dial.ts`，给本机连接器（第 6 条）用；重连、退避、网卡和睡眠检测归第 6 条。原型的隧道检查改成了回归 `test:hub-tunnel`（真 Hub + 用正式拨号原语的假本机）。实现时补定的几处：

- 握手成功的 101 应答里带 `x-navi-hub-account`（base64url 的 JSON：`{ userId, name, admin, admins }`），5.5 说的「握手时 Hub 回给本机绑的是哪个账号、是不是管理员、管理员是谁」就是它。
- 拨号时可以另给签名里写的 Hub 主机名（`hubHost`）。只有拨的地址和公网地址不是同一个时才要，比如经一层透明的中间层；Hub 照旧只认它自己配置的公网主机名。
- 撤销：网页解绑、命令行解绑（另一个进程）、停用账号、换绑，回归里都钉了「已连着的隧道当场失效、再拨被拒」。同一进程里的撤销直接断，别的进程的靠每 2 秒那次复核。
- **撤销和复核管的是所有还没关掉的会话**，不只是还接新请求的那一条（审查第 1 轮发现）：本机发了 GOAWAY 之后，会话不再接新流，已经开着的 SSE 却照样在传。原先一收到 GOAWAY 就把它从注册表里拿掉，之后的解绑、换绑、停用都找不到它，解绑成功了实时消息还在推。现在它退出「接新请求」那一格，但要等会话真正关掉才退出撤销的范围，心跳也照跑。
- **「Hub 上有没有你这份前端」的先后由本机守**（审查第 1、2 轮发现；协议在 `shared/src/hub.ts` 的 `HubWebStatus`）：几条通知可能同时在路上，本机处理完成的先后不一定是发出的先后，Hub 超时放弃的一条本机也可能照样处理完 —— 只在 Hub 这一头给回执排序，本机照样会被一条迟到的旧通知改错，Hub 还以为它是对的。所以：
  - 每条通知带这条隧道会话里的发出序号 `seq`（从 1 起、只增）；
  - **本机只采用当前这条隧道会话上、比已采用的更大的那一条**，别的（旧会话上迟到的、序号更小的）不改状态；不管采没采用都回 `{ appliedSeq }`，报自己此刻采用的是第几号。第 6 条的本机连接器照这条实现；
  - Hub 只按本机报回的号认定对方的状态（号只增不减，取见过的最大值），不按「哪一次请求回了 2xx」。而且「本机采用了第 n 号」只在 Hub 之后没再发过更大的号时才等于「本机此刻停在第 n 号上」：发过却没等到下文（失败、超时、回执丢了）的那几条，本机可能已经采用了（审查第 3 轮发现：确认过「有」→「没有」那条被采用但回执丢了 → 状态又回到「有」，按旧确认去重就再也不说了）。所以只有「最后发出的就是本机报回已采用的那一号、内容正是现在要说的」才不发，别的情况都在心跳时用新号把现在的状态重申一遍；换了一份前端、「有没有」却没变（两份 Hub 都有）也要说。「号 → 内容」只留最近 16 条，报回的号查不到内容就当不知道，照样重申。
- **身份问答按发出先后取号**，迟到的旧身份不把新的盖回去。发页面前去借本机页面文档也先取一个号：借的工夫里已经采用了更新的身份（心跳问到的），这份文档就是迟到的旧的，不认。发哪一份页面、缺了怎么解释，用同一份身份快照。

### 4.3 原型实测（Linux 容器：Debian 12、nginx 1.22.1、Node 22.24.0、arm64）

命令：`APT_MIRROR=mirrors.ustc.edu.cn node hub/proto/test/run.mjs`。它会起这些容器：

- **hub**：nginx（按 `hub/templates/nginx-navi.conf` 生成配置）+ Hub。Hub 只听 `127.0.0.1:4317`，实测监听表里没有别的地址。
- **local-a 到 local-d**：四台本机。local-b 是自己构建的开发版；local-c 走一层「只放行 WebSocket」的代理；local-d 自己构建了前端，却沿用官方版本号。
- **release**：假的发布地址。
- **client**：探针，每 200ms 经 nginx 问一次 `/api/health`，同时开着一条 SSE。

这一轮建的容器、网络、卷都带本轮编号的标签和名字前缀，清理只按这个标签找，不碰机器上别的 Docker 资源。任何一项不过，驱动都以非零退出。完整输出在 `hub/proto/test/last-run.txt`，摘要：

| 项 | 结果 |
|---|---|
| 未登录访问 `/api` | 401 |
| 经 443 → nginx → Hub → 隧道 → 本机 | 通，走的是 Upgrade 通道 |
| 20MB 上传 | 逐字节一致，141ms |
| SSE（每 500ms 一条） | 10 条全部到达，最大延迟 3ms，没被 nginx 缓冲 |
| 100 个并发慢请求（每个 300ms） | 全部成功，总共 398ms（一条隧道多路复用） |
| 浏览器断开 8 条 SSE | 本机那头的订阅全部释放 |
| 本机返回 HTML 或 SVG | 只能下载，带 sandbox 和 nosniff，`Set-Cookie` 被去掉 |
| agent 产出页（本机已 sandbox） | 原样内联 |
| 浏览器带 cookie、authorization、伪造头 | 都没到本机 |
| 两个账号 | 各自只到自己的本机 |
| Hub 发的页面资源 | 不永久缓存，带内容 ETag；内容没变时核对一次拿 304 |
| 只放行 WebSocket 的代理 | 先收到 426，再退到 WebSocket，前后 6ms；WebSocket 上 5MB 上传和 SSE 都正常 |
| 管理员在服务器上解绑一台正连着的本机 | 读和写都当场 503（4ms 内），Hub 状态显示不在线，那台本机再拨号被拒（401） |

故障恢复（心跳 15 秒、超时 10 秒）：

| 故障 | 页面请求 | SSE | Hub 判定离线 |
|---|---|---|---|
| nginx reload | 一次也没失败，隧道没断 | 没断 | — |
| nginx stop 后 2 秒再 start | 故障结束后 2.4s 恢复 | 故障结束后 4.0s 重连 | 2.3s |
| Hub 进程被杀，1 秒后拉起 | 拉起后 1.9s 恢复 | 3.0s 重连 | 没判离线（Hub 自己重启，离线状态从头算） |
| 本机断网 40s，回来时换了 IP | 网络恢复后 0.1s | 1.7s 重连 | 5.7s |
| 本机闪断 5s，IP 不变 | 0.9s | 2.0s | 5.6s |
| 本机睡眠 60s（冻结进程，期间断网，对端的 FIN 收不到） | 唤醒后 0.5s | 1.9s 重连 | 6.2s |
| 空闲 115s（只有心跳） | 没有重连 | — | — |
| 没人在用时本机掉线（只靠心跳，没有请求触发探测） | — | — | 12.5s（上限 25s） |

产物仓库另有一组单机检查（`store-check.mjs`，驱动先在 Linux 容器里跑它）：同名不同内容的两份自编译前端切换后，浏览器带旧 ETag 核对拿到新内容；8 个进程同时导入、仓库里摆着残留目录，另一个进程连读 31 万次，发布后一次也没读不到，残留目录原样留着；同内容先当开发版、后以签名包导入，官方身份认得出来；自编译却沿用官方版本号，下载一次就判「内容不一致」。

上面几行的「Hub 判定离线」都是在探针持续访问（相当于有人开着页面）时量的；最后一行是没人访问的情况。SSE 的重连时间里含探针模仿 EventSource 的 1 秒重试间隔。

**原型没覆盖、正式实现要补测的**：

- 真机睡眠：容器的 pause 冻结了进程，但内核没有挂起；
- Windows 和企业代理（第 9 节单列的那一项）；
- 跨公网的高延迟和丢包；
- 本机直接进程内派发到 Hono app（原型的本机是个假 Navi）。

### 4.4 nginx

模板在 `hub/templates/nginx-navi.conf`，原型就是用它跑通的，只换了域名和证书路径。要点：

- 隧道单独一个 `location ^~ /_hub/tunnel`，配置如下：
  - `proxy_http_version 1.1`
  - 用 `map $http_upgrade` 生成 `Connection`，并传 `Upgrade` 头
  - `proxy_buffering off`
  - `proxy_read_timeout 1h`、`proxy_send_timeout 1h`。隧道两头每 15 秒互相 ping，只要比它长就行。
- 其余路径：`proxy_buffering off`（SSE）和 `proxy_request_buffering off`（大文件上传边收边转）、超时拉长、`client_max_body_size 64m`。
- **每个 location 都要用 `$remote_addr` 覆盖 `X-Forwarded-For`，并设 `Host $host`。** Hub 靠「带没带转发头」判断请求是不是本机直连（沿用 `auth/remote-access.ts` 的 `isLocalDirectOrigin`）。少设一处，公网请求就会被当成本机直连。
- 浏览器那一侧开 HTTP/2，页面上同时开着的几条 SSE 就不会撞上 HTTP/1.1 每个域名 6 条连接的上限。nginx ≥ 1.25.1 要写成 `http2 on;`，模板注释里写了。
- 实测 `nginx -s reload` 不会断掉已建立的隧道：老 worker 会一直撑到连接自己结束。

**本机这一侧已实现（第 14 节第 6 条）**，`server/src/hub-local/connector.ts`，照原型 `hub/proto/local.mjs`：

- 心跳每 15 秒一次 PING，10 秒没回判死；退避 0.5 秒起翻倍、最长 10 秒、±20% 抖动；被 Hub 拒（401）最长 60 秒，并落「被拒」状态写着 Hub 给的原因。
- 睡眠按墙钟判：每 2 秒看一次，一次跳过 10 秒以上就用 3 秒超时立刻探一次。网卡地址变了：等着重拨时提前醒来，连着时同样立刻探一次（原型只做了前一半，换了网旧连接多半已死）。
- Upgrade 被中间层吃掉（非 401 的失败）就改走 WebSocket，这个进程里对这台 Hub 一直用它。
- 证书问题单独说成「证书不受信（错误码）」，和「连不上」「域名解析不出来」分开（第 9 节 Windows 那一项）。
- `/api/health` 的 `instance.hub` 段：`{ url, state, transport, since, lastError, webOnHub }`，没绑定是 `null`；只有本机直连读得到 `instance` 段。

## 5. 版本对齐

### 5.1 现状与要补的

实现之前没有可对齐的版本号：

- 前端没有版本常量；
- `/api/health` 不报版本；
- `server/package.json` 是 `0.0.0`；
- 只有桌面壳自己知道版本号（`DesktopAppSettings.tsx:40` 从壳里取）。

已实现（第 14 节第 2 条），下面写的是实际做法：

产物身份和运行时元数据要分开：**指纹只描述 `web/dist` 里的文件，不进 `web/dist`**，否则编进去就改了内容、指纹又对不上，是个循环。

1. **构建完成之后**再算身份，写到 `web/dist` **外面**的 `web/build-manifest.json`：`{ version, commit, webHash, files: {路径: sha256} }`。
   - `webHash` = 对「路径 + 文件 sha256」按路径排序后再取一次 sha256，与打包时间、tar 元数据无关。算的范围就是 `web/dist` 里的全部文件，没有排除项。算法在 `shared/src/web-build.ts`，与原型 `hub/proto/web-store.mjs` 的 `webHashOf` 一致（回归里钉了一个固定向量）。Hub 的产物仓库导入时也用这一份。
   - 由 vite 构建插件 `web/vite/build-manifest.ts` 写，所以任何一次 `vite build` 都会产出它。构建开工先删掉上一份，只有文件全部写完才写新的一份，构建失败就没有身份，不会留一份说错的。（插件写在 `writeBundle`：vite 构建失败时照样调 `closeBundle`，而且不带错误。）
   - 前端打包时**不编进**任何指纹。`version` 目前也没编进前端（页面用不上）。正式发布构建取 release.yml 的 `inputs.version`（经环境变量 `NAVI_RELEASE_VERSION`）；源码构建为 `dev+<短提交号>`。
   - 桌面版（mac、Windows）打包时把 `web/build-manifest.json` 和 `web/dist` 一起拷进运行时（`desktop/shared/runtime-bundle.mjs`），缺了它打包直接停。
2. 本机在隧道握手时报 `version` 和 `webHash`。`/api/health` 的 `instance` 段也加上这两项（只对本机直连回答，照现有口径；没有构建身份时是 `null`）。本机每次用时现读 `web/build-manifest.json`，所以源码检出里重新构建、不重启服务，报的也是新的一份。
3. 页面在**运行时**才知道自己是哪一份：发页面的一方（Hub，或本机自己的 `serveSpa`）在交出 `index.html` 时盖一个 `<meta name="navi-web-hash">`，和盖真人动作凭据是同一个时机、同一种「数据不是代码」的做法（见 3.4）。
   - 盖的是**这份文档**的身份，不是此刻磁盘上的身份：构建到一半时身份文件已删、dist 正在改写，读文档和读身份之间也可能换了一代。所以本机按文档字节和身份里记的 `index.html` 的 sha256 比对，对上才盖指纹，对不上或没有身份就盖**空串**。
   - 空串的意思是「认不出是哪份」，不是「不用比」：之后接口报出任何指纹，页面都算换过版。只有不是 navi 交的文档（vite 开发服务器）才不带这个 meta，不比。Hub 发的页面一律带指纹。
4. **「刷新」提示（与早先的提议不同，改了）**：早先写的是「Hub 转发的每个响应带 `x-navi-local-web-hash`」。实际做法是**本机自己**给每个 `/api` 响应带 `x-navi-web-hash`（本机此刻的那一份，被闸拒掉的响应也带）。前端比页面 meta 和这个头，不一致（本机升级了、或重新构建了，页面还开着）就在页顶提示「Navi 已更新 · 刷新」，提示出现后一直留到重新加载（后到的旧响应不收回它）；断线重连后主动问一次 `/api/health`。
   - 为什么改：本机直连和经 Hub 用的是同一套比法，Hub 不用另外加头。Hub 握手时记下的指纹在「重新构建、不重启」后会过时（5.5），本机自己报的不会。
   - 对 Hub 的要求：第 3 节那道响应头的闸要**原样放行** `x-navi-web-hash`；Hub 自己处理的接口（`/api/hub/*`、账号）不发这个头。前端只看带这个头的响应，所以这几条接口不会触发误报。

**发布时还要保证的一件事（留给第 14 节第 8 条「发布」）**：官方 `navi-web` 包、mac 两个架构的包、Windows 包里的 `web/dist` 必须是**同一份文件**，否则同一个版本号会算出不同的指纹，官方桌面版的用户在 Hub 上就会被当成「自己构建、却沿用了官方版本号」（5.3）。现在 release.yml 的三个构建 job 各自 `npm run build` 一遍前端。同一台机器上同一份源码重复构建，指纹一致（已实测）；跨操作系统没有验证过。另外 `web/dist` 构建时**不清空**（`web/vite/asset-retention.ts` 留着旧分块，给还开着的旧页面懒加载用），旧分块也算进指纹。所以只有从干净检出构建出来的才可复现。稳妥的做法是：前端只构建一次，三个 job 和 `navi-web` 包共用这一份；或者至少在发布前核对几个包里的 `webHash` 是否相同。

### 5.2 Hub 的产物仓库

- **一份产物** = `web/dist` 全部文件 + `manifest.json` + `manifest.sig`（发布签名）。打包成 `navi-web-<版本>.tar.gz`，见 `hub/proto/pack-web.mjs`。
- **按 `webHash` 存。** 同一个版本号底下内容不同（本机改过，或是自己构建的），hash 就对不上，按「没有」处理。**版本号只是给人看的标签和下载地址的一部分，真正的判据是内容 hash。**
- **导入时逐项核对，全部通过才发布：**
  - 签名，验不过就拒收；
  - 每个文件的 hash；
  - 不许多文件、少文件，不许路径越界；
  - 整体 `webHash`。

  实测被改过的官方包会被拒（「文件内容与 manifest 不符：index.html」），未签名的包不加 `--allow-unsigned` 也会被拒。
- **发布是原子的，「已导入」只认完整性标记。** 整份产物连同 `meta.json` 先在临时目录里备齐，最后一次 rename 进仓库；`meta.json` 就是「这一份已完整发布」的标记。所以读的一方（服务进程）要么看不见它，要么看见完整的一份。
- **已发布的产物不改、不挪、不删**，导入（命令行、自动下载、本机设置上传都是同一段代码）只做两种写：
  - 把备齐的整份 rename 进仓库。rename 顶不掉非空目录，撞上别人刚发布的同一份只会失败，那就算成功；
  - 往已发布的产物里**追加**来源记录，每条一个文件，先写临时文件再 rename，只增不改。

  没有「先看一眼、再删」的步骤，所以并发导入删不掉别人刚发布成功的产物。唯一的删除（5.5 的清理）和这两种写、以及记使用时间，在同一把跨进程短锁里做（`resource-claim.ts` 那把，`web-store.ts` 的 `exclusive`），各自的判据在锁里重读一遍再动手（审查第 1 轮发现）：rename 只让「搬走」这一下原子，不让「它仍然该删」原子 —— 清理看完一眼、动手之前，另一个进程可能刚给它追加了官方来源，或者刚有浏览器请求过它。锁只持有几毫秒，解包写临时目录、删回收站都在锁外。等锁不同步卡住：服务里只试一次，拿不到就让出事件循环、隔一会儿再试（最多 15 秒），否则命令行导入正占着锁时，页面请求记一下使用时间就会把整个服务卡住。目录在而标记不在的残留（老版本中途失败、或者人为摆的）也不删，顺延到 `<hash>~1`、`<hash>~2` 这样的固定备用名发布；名字是固定的，并发导入落到同一个名字上，只有一个真发布。实测：8 个进程同时导入、仓库里还摆着残留，另一个进程一直读，发布后一次也没有读不到。
- **来源记录只增不减。** 同一份内容可能先被当作开发版导入、后来又以官方签名包导入。第二次不重复存文件，但要把「验签确认是官方 x.y.z」追加上去，否则「这一版的官方内容在不在」永远看不出来（5.3 会一直停在「正在准备」）。判断某个版本号的官方内容时，认仓库里任何一条验签过的来源，也认这一次实际下载到的内容。
- **发布签名**用一把专门的 ed25519 密钥：私钥放在发布流水线的 secret 里，公钥编进 Hub。它不能复用 Sparkle 或 Windows 的签名密钥，用途不同，泄露的后果也不同。
- **发页面的规则：**
  - **一律不发永久缓存**：`index.html` 和 `/assets/*` 都是 `no-cache`，加以文件内容 sha256 为值的 ETag。浏览器每次带 `If-None-Match` 核对，内容没变就回 304，没有正文。
    - 为什么不对 vite 带 hash 的 chunk 发永久缓存：「这个路径现在只有一种内容」只是此刻仓库的状态，不是这个 URL 永远的身份。管理员以后导入一份同名不同内容的自编译产物（比如 `assets/main.js`），已经被浏览器永久缓存的旧内容撤不回来，新页面就会跑旧代码。
    - 代价是每次打开页面，每个用到的资源多一次核对请求。走 HTTP/2 多路复用、304 不带正文，代价小。
    - 要省掉这次核对，得让 URL 本身带上产物身份（比如资源路径里带 `webHash`），这要改前端的构建配置，第一期不做。
  - `/assets/*` 先在这个人当前的版本里找，找不到再按文件名到全部版本里找。这样本机升级后，还开着的旧页面懒加载旧 chunk 不会 404（实测确认）。只有这个路径在全仓库里只有一种内容时才跨版本兜底；有歧义（比如 `assets/main.js` 有两种内容），就只从这个人自己那一份里发。

### 5.3 缺产物时

| 情形 | Hub 怎么做 | 实测 |
|---|---|---|
| 官方版本（`x.y.z`），发布地址可达 | 后台下载并验签，页面显示「正在准备 x.y.z 的页面」，3 秒后自动刷新 | 0.27s 后改发新版本 |
| 官方版本，下载失败（国内服务器连 GitHub 不稳） | 一分钟内不重试。提示页写明下载失败的原因，并给出 `navi hub import-web navi-web-x.y.z.tar.gz` | 离线导入后立即改发 |
| 自己构建的开发版 | 提示页写明「你的 Navi 是自己构建的版本（版本号、指纹前 12 位）」。管理员看到「在你电脑上的 Navi 里点 设置 → Hub →『把这份前端传到 Hub』」和带 `--allow-unsigned` 的导入命令；其他人看到「请管理员（名字）导入」。Hub 绝不自动从本机取代码，见 5.5 | 导入后立即改发 |
| 自己构建、却沿用了官方版本号 | 完成的判据是**内容**：官方这一版已经在仓库里（或刚下载下来）、指纹却不是本机要的，就和开发版一样给导入提示，不再反复下载。下载到的包里写的版本号和请求的不一致，按下载失败处理 | 提示页第一次就给出导入命令，发布地址没有再被请求 |

- 下载地址：`https://github.com/noroot777/navi/releases/download/v<ver>/navi-web-<ver>.tar.gz`。Hub 设置里可以改成镜像地址。
- Linux 服务器版的发布包里预置最近 5 个版本的产物。

### 5.4 Hub 和各人本机的版本差

- Hub 自己处理的那一小段接口（账号、登录、`/api/hub/*`）会被**各种版本的前端**调用，所以这一段要保持向后兼容。代价可控，这几条接口很少动。
- **定为**：Hub 支持的本机版本区间是 `[Hub 版本往前数 10 个版本, Hub 版本]`。
  - 本机比 Hub 新：页面照发（产物从发布地址拉），但顶部提示「这台 Hub 比你的 Navi 旧，账号相关功能可能不全，请管理员升级 Hub」。
  - 本机比区间还旧：提示升级本机。

### 5.5 本机设置里的「把这份前端传到 Hub」

开发版的前端只有管理员显式导入才收（5.2）。命令行要先打包、scp、再 ssh 上去导入，太绕，所以本机设置里加一个按钮代替它。**效果等同 `navi hub import-web --allow-unsigned`**：走同一段导入代码，同样逐项核对文件 hash、整体 `webHash`、路径不越界，同样原子发布；只是没有签名这一项。

**认证：管理员本人，用管理员自己的个人密钥，每次现输。**

1. 管理员在**自己电脑上的本机 Navi** 里打开 设置 → Hub，点「把这份前端传到 Hub」。
2. 弹出一个确认层，写明「这份前端没有官方签名。导入后，凡是报出同一指纹的本机，Hub 都会把它发给对应的浏览器」，下面一个输入框：「Hub 管理员的个人密钥」。
3. 本机 server 把 `web/dist` 和 `web/build-manifest.json` 打成和官方产物同样形状的包（只是没有 `manifest.sig`），用 `Authorization: Bearer <密钥>` 经 **Hub 的公网地址**（`https://<域名>/api/hub/web-builds`）上传。这和手机 app 用个人密钥访问是同一个口径（`auth/middleware.ts` 的 `bearerActor`）。
4. Hub 只认请求里的这把密钥：对应的账号必须是**管理员、且未停用**，否则回 403「只有 Hub 管理员能导入自己构建的前端」。密钥在读包体之前就核对，不过就不收包体、不落盘。
5. 密钥只在这一次请求里用：本机不存、不写日志、不进操作记录，请求结束就丢。

为什么这样定：

- **不能凭隧道或本机身份。** 隧道虽是本机拨出的，上面跑的 HTTP/2 却是 Hub 当客户端，只有 Hub 能发请求，本机没法经它往 Hub 发请求；`/api/hub/web-builds` 也不认机器签名。所以「绑定了 Hub 的本机」本身什么都传不上去，被人控制的本机也不行。
- **不在 Hub 的网页上点。** 管理员自己就是用开发版的那个人，Hub 上还没有这份前端时，Hub 正好发不出他要的页面，网页里的按钮够不着。本机设置页是本机自己发的，永远打得开。
- **不用一次性上传码。** 要先去 Hub 网页上领码，和上一条撞在一起；用个人密钥现输，最少一步。密钥经过的是管理员自己的电脑，不比他在这台电脑的浏览器里登录 Hub 多暴露什么。

Hub 留账：谁、什么时候、版本号、指纹、文件数、大小、来源（本机设置 / 命令行）。`navi hub list-web` 和 Hub 的产物列表都显示来源。自编译的产物 Hub 只清「不在最近 5 份里、并且 30 天里没有被任何浏览器请求过（页面和资源都算）」的那几份。判据看浏览器实际有没有在用，不看在线本机报的是哪一版：本机升级后，还开着的旧页面照样要懒加载旧版本的资源。超过 30 天没碰过的旧页面再去拿资源会 404，前端按 5.1 提示刷新。

**非管理员看到什么。** 握手时 Hub 回给本机「绑的是哪个账号、是不是管理员、管理员是谁」。非管理员的本机设置页没有上传按钮，只有：

- 一句「Hub 上还没有这份前端。只有 Hub 管理员（名字）能收自己构建的前端」；
- 「导出前端包」按钮：存成 `navi-web-<版本>-<指纹前 12 位>.tar.gz`，旁边附管理员要跑的那条 `navi hub import-web --allow-unsigned <文件>`。

**每次重新构建后怎么提示「Hub 上还没有这份前端」。**

- 源码检出里 `npm -w web run build` 不用重启 server 就会换掉前端，所以握手时报的指纹会过时。隧道上只有 Hub 能发请求，于是由 Hub 来问：每次心跳（15 秒）顺带 `GET /api/hub/identity` 取本机当前的 `{version, webHash}`；发 `index.html` 前取本机页面文档时（3.4）也顺带读到。不断开隧道。
- Hub 发现「有 / 没有」变了，或者刚导入完一份，就经隧道 `POST /api/hub/status` 告诉本机。这两条本机路由只认 Hub 来源（hub-routes.md）。
- 本机设置页的 Hub 那一行，状态从「已连接」变成「已连接 · Hub 上还没有这份前端（dev+abc1234 · 指纹前 12 位）」，按钮就在这一行末尾。只写在这一行，不弹 toast，不加横幅；导入完成后这半句自己消失。
- 经 Hub 打开时看到的是 5.3 的提示页，管理员那一版直接写「去你电脑上的 Navi 设置 → Hub 点『把这份前端传到 Hub』」。
- `/api/health` 的 `hub` 段加 `webOnHub: true | false`，诊断能读到。
- 官方版本不走这个按钮：Hub 自己去发布地址拉；拉不到时提示页照 5.3 给命令。

**Hub 一侧已实现（第 14 节第 5 条）**：产物包格式在 `server/src/hub/web-bundle.ts`（tar.gz 自己写的，`hub/tar.ts`，不收链接成员），仓库在 `hub/web-store.ts`（数据目录下的 `hub-web/`），下载在 `hub/web-fetch.ts`，上传接口和 Hub 设置在 `hub/web-routes.ts`，命令在 `hub/cli-web-commands.ts`。回归 `test:hub-web-store`（原型 `store-check.mjs`）、`test:hub-web-pages`（原型 `checks.mjs` 里版本对齐那几组）。实现时补定和发现的几处：

- **发布签名的公钥**编在 `hub/release-key.ts`。对应的私钥已经生成，放在开发机仓库之外（`~/.config/navi/hub-web-release-signing.pem`），第 8 条「发布」要把它放进发布流水线的 secret，绝不进仓库。环境变量 `NAVI_HUB_RELEASE_PUBKEY` 可以换掉公钥，给回归测试和自己 fork 发布的人用。
- **下载地址**是 Hub 设置 `hubWebDownloadBase`，空串就是缺省的 GitHub 发布地址。网页上 `GET/PATCH /api/hub/settings`（管理员），命令行 `navi hub set web-download-base <地址|default>`，写的是同一个键，服务跑着也立刻生效。`navi hub fetch-web <版本> --from <地址>` 只这一次从别处拉。
- **来源记录**带 `source`（发布地址下载 / 命令行导入 / 本机设置上传 / 随 Hub 安装）和 `by`（上传的管理员名字，或者执行命令的系统用户）。`navi hub list-web` 和 `GET /api/hub/web-builds` 都列出来。
- **留存**：启动时清一次，之后每 6 小时一次。验签过的官方产物和随 Hub 安装的那份永远不清。这一轮没清成（锁一直被占着、磁盘出错）只记一笔，下一轮再清，不拦着 Hub 起来；回收站删到一半失败的，下一轮接着删。
- **上传**：包体上限 64MB（和 nginx 模板一致）；不带 `Authorization: Bearer` 回 401，带了但不是启用中的管理员回 403，都在读包体之前。
- **提示页**：「正在准备」3 秒刷新，刚好下载完的那一下 1 秒；下载失败的那一页 60 秒刷新，和不重试的间隔一致；自己构建的那一页 10 秒刷新，管理员传完它自己就换成新页面。
- **发现并修了一处竞态**：本机重新构建、不重启时，发页面那一刻从页面文档上先认到新指纹，版本号却要等下一句身份问答。拿「新指纹 + 旧版本号」去挑提示页，会把官方新版说成「自己构建、沿用了官方版本号」。现在发页面先等这一句问答补齐版本号再挑。
- **本机那两条路由**（`GET /api/hub/identity`、`POST /api/hub/status`）是第 6 条的，已实现：本机只采用当前这条隧道会话上号更大的那条通知，回已采用的号；Hub 说的指纹不是本机此刻这份前端时，`webOnHub` 答 `null`（不知道），不沿用旧的答案。本机还没有它们时，Hub 沿用握手时报的身份，状态每次心跳重发一次（一条很小的请求），直到本机报回它采用了。
- **5.4 的版本差横幅**：Hub 在 `/api/auth/state` 的 `hub` 段报自己的版本（`hubVersion`）和本机报的版本，提示本身归第 7 条前端。

**本机一侧已实现（第 14 节第 6 条）**：打包在 `hub-local/web-pack.ts`，上传在 `hub-local/hub-client.ts`，接口 `POST /api/hub/upload-web`（`{ adminKey }`）、`GET /api/hub/export-web`（附件，响应头 `x-navi-import-command` 带管理员要跑的那条命令），都只认本机直连。Hub 回 403 时本机原样转述，并带上 `hubStatus`。本机前端的位置可以用 `NAVI_TEST_WEB_ROOT` 换掉，只给回归测试用（`web-build.ts`）。

## 6. 身份

### 6.1 绑定

1. 用户在浏览器登录 Hub，在「我的账号 → 绑定本机」拿到一次性绑定码（10 分钟有效）。
2. 在本机 Navi 的「设置 → Hub」里填 Hub 地址和这个码。本机先显示一段确认文字（6.6 的告知），用户确认后再提交。
3. 本机用自己的 ed25519 机器身份（`server/src/handoff-identity.ts`，私钥不出机器）签 `navi-hub-bind-v1\n<Hub 主机名>\n<ts>\n<nonce>\n<码>`，提交到 `/_hub/bind`。
4. Hub 核对码和签名，记下「指纹 → 账号」。

第一期**一个账号只绑一台本机**，新绑的顶掉旧的（换电脑的情况），旧的那台再连就被拒。

解绑有三条路，任何一条都会当场断开隧道：

- 本机设置里点「断开并解绑」；
- 用户在 Hub 的「我的账号」里解绑；
- 管理员在网页上或服务器命令行里解绑。

**Hub 一侧已实现（第 14 节第 4 条）**，给本机连接器（第 6 条）用：

- 接口形状在 `shared/src/hub.ts`：`HubBindCode`、`HubBindingView`、`HubBindRequest`、`HubBindResult`。签名内容由 `hubBindCanonical` 生成，两边共用。
- 表在 `server/src/db/schema-hub.ts`：
  - `hub_bindings`：指纹唯一。「一个账号一台」写在代码里，没写进索引，第二期放开时不用迁移；
  - `hub_bind_codes`：只存哈希。
- 读写在 `server/src/hub/bindings.ts`，接口在 `server/src/hub/routes.ts`：
  - `POST /api/hub/bind-code`；
  - `GET /api/hub/bindings`：管理员看全部，成员只看自己的；
  - `DELETE /api/hub/bindings/:指纹`：成员只能解自己的；
  - `POST /_hub/bind`：本机交码 + 签名，签名时间戳只收前后 2 分钟；
  - `GET /api/hub/health`：免登录。
- 绑定码 12 位，按 `XXXX-XXXX-XXXX` 显示，去掉了易看错的字符，抄的时候大小写和分隔符不算数。用过一次即作废；同一个人再要一个，旧的作废。
- 同一台机器拿另一个账号的码再绑，就从原账号名下挪走：一台机器同一时刻只属于一个账号。

**本机一侧已实现（第 14 节第 6 条）**，代码在 `server/src/hub-local/`，回归 `test:hub-local`。实现时补定和发现的几处：

- **Hub 侧补了两条接口**（`hub/routes.ts`）。原稿第 2 步要在绑定前显示 Hub 地址和管理员名字，第 1 条解绑路径要本机自己解，Hub 原来都没给：
  - `POST /_hub/bind/preview`：拿码问「会绑到哪个账号、管理员是谁」，码不作废；
  - `POST /_hub/unbind`：本机用这台机器的私钥签 `navi-hub-unbind-v2\n<Hub 主机名>\n<ts>\n<nonce>\n<指纹>\n<绑定号>`（`hubUnbindCanonical`），只撤那一号（见下面「绑定号」）。
- **只签用户填的那个地址的主机名。** 预览时 Hub 会报自己的公网地址，和用户填的对不上就当场 409，写明该填哪个；不拿 Hub 自报的主机名去签，免得一台 Hub 借本机的签名去别的 Hub 用。
- **只有自用的 Navi 能绑 Hub，而且一直要是自用的。** 经 Hub 来的请求以机主管理员的身份往下走，多人实例里「机主」是谁说不清，转了多人它就成了账号名册之外的管理员入口。所以绑着 Hub、正在绑 Hub 时不让转多人（`auth/mode.ts` 的 `hubBlocksMultiUser`：网页转换和 `navi hub init` 在建目录之前先问它，被拒时一个字都不落盘，`setInstanceMode` 自己再拦一道；先解绑再转）；万一和一次在途的绑定撞上转成了多人，绑定在写下之前再核一次模式，连接器不连、身份闸一律拒；看状态、收紧、解绑这几样多人模式下照样让实例管理员做，不会锁死。
- **两端靠「绑定号 + 待撤回」收敛**（`hub-local/state.ts` 顶部，`hub-local/cleanup.ts`）。绑定和解绑都要跨一次到 Hub 的网络往返，只在本机这一侧加防线挡不住乱序（审查实测过：旧的解绑迟到，会删掉刚绑上的新绑定；绑定的答复丢了，Hub 上留着一条本机不知道的绑定）。所以：
  - **每条绑定一个号**，本机出发前自己定（`HubBindRequest.bindingId`），Hub 拿它当这条绑定的主键（`hub_bindings.id`，不加列）。本机发起的撤回只撤那一号，已经不在了（解过、被新绑的顶掉）答 404、什么也不删：迟到的撤回删不到之后新绑的那条。号不进绑定签名：它只给这条绑定起名，被改了的后果是撤回对不上号、什么也不删；不给号（命令行、旧客户端）由 Hub 生成。
  - **待撤回**：出发去绑之前先记一笔「这个号没记成绑定就去 Hub 撤回」，记成绑定的那一下同一个事务里划掉；Hub 明确拒了（4xx）就是没绑上，直接划掉；连不上、超时、5xx、答复没收完或读不懂都算「不知道」，当场按号撤一次。解绑时把旧的号记进来再去撤。没撤成的留着，启动时和之后每分钟自动重试，撤成了（或 Hub 说那个号已经不在）才划掉；设置页看得到还有几条、最近一次为什么没撤成（`HubConnectionView.cleanup`），点「断开并解绑」也当场再试。按号撤，重试多少次都不会误伤。
  - **绑定代号**（只在进程里）：换上一条新绑定、解绑都加一。本机这一侧跨网络的回写出发时记下代号，回来写时代号变了就不写：绑定作废（再按号撤回）、旧会话的账号信息不落到新绑定上、飞书那一问不答到换过的绑定上。改飞书深链和「这条绑定还在」放在同一次排队里核对，中途解绑了深链也不动。
  - 同一时刻只许一次绑定在途。在途时点「断开并解绑」就是取消它（首次绑定也一样），回来作废并按号撤回；在途时关掉「允许经 Hub 访问」记在它身上，绑成了也是关着的。
- **放宽只认本机直连。** 收紧（关掉、关掉某一项）不挑本机上的来源；打开开关、打开「允许经 Hub 访问」只认本机直连，配对的手机也不行。本机设置 → Hub 那几条接口经 Hub 一律不收。
- **本机解绑**先把本机这一头收掉（当场断开、不再拨），再按号去 Hub 上撤；Hub 那头已经没有这一号（404）也算撤成了，连不上 Hub 就记进待撤回、自动重试，并如实说「Hub 上的绑定暂时还在」。
- **Hub 的答复要读得懂才算数**：答复头到了正文没收完、2xx 但不是该有的形状（中间代理回了 HTML）都按「不知道」处理，回 502 写清，不当成功、也不报内部错误。
- **只有拿到单实例锁的那份进程拨隧道**，预览实例不拨：同一把机器身份同一时刻只能有一条隧道。
- **经隧道的响应去掉 HTTP/1 的逐跳头**（`Transfer-Encoding`、`Connection` 等）。本机路由照 HTTP/1 写，事件流就带着 `Transfer-Encoding: chunked`，HTTP/2 上带它 Node 当场抛错，经 Hub 的页面一条推送都收不到。

### 6.2 经 Hub 进本机的请求：一种新的、可收回的凭证类别

- 本机收到隧道上的请求后，以 `{ kind: "hub", userId: 本机机主, hubUserId, hubName }` 的身份做**进程内派发**，直接调用 `app.fetch`。
  - 身份绑在 Request 对象上（模块私有的 WeakMap），做法与 `server/src/auth/im-actor.ts` 完全相同。
  - **不经回环再打一遍 HTTP**，否则它会被当成本机直连。
  - `@hono/node-server` 的 `getRequestListener` 支持 http2 兼容 API，可以直接挂在隧道的 http2 server 上，派发前把身份登记进 WeakMap。
- 这种请求**不算本机直连**，`isLocalDirectOrigin` 恒为 false；也不能带 cookie 或 authorization，Hub 已经去掉，本机再拒一道，同 `imGate`。
- **收回**：解绑或关掉开关后，当前隧道当场断开，之后的握手被拒。已在途的 SSE 随隧道一起结束。
- **路由分类在本机**（权威在本机，因为风险在本机）：
  - 每条路由归到一类：「Hub 来源可用」「Hub 来源默认关、本机可开」「Hub 来源永不可用」，各类包含哪些路由见 2.2。
  - 加一条**回归测试**：枚举 Hono 上注册的全部路由，没归类的就失败。新加路由时不归类就过不了，比在 md 里写规则可靠。

**已实现**：
- 身份登记在 `hub-local/principal.ts`，闸在 `hub-local/gate.ts`（`authGate` 第一个调它）。actor 是 `{ kind: "hub", userId: 机主, role: "admin" }`，Hub 账号名只用来留账。`requestOrigin` 对 Hub 来源恒报「不是本机直连」：`:authority` 写成 localhost、带 `X-Forwarded-For: 127.0.0.1` 都没用。
- 收回不只靠断开：每条隧道会话登记在一份「还活着」的名单里，收回时先从名单上拿掉，闸再按名单拒，断开前就到了的请求也进不去。
- 分类逐条写在 `hub-local/route-table.ts`（按方法 + 路由，不按前缀），判定在 `hub-local/route-policy.ts`：一个请求匹配到的所有路由（中间件也算）取最严的一类；没归类的拒；`/api` 之外只放 `GET /`（Hub 借页面文档，3.4）；预览回 409「经 Hub 访问时不提供预览（第一期）」。Hub 专用的 `GET /api/hub/identity`、`POST /api/hub/status` 别的来源一律 404。
- 回归 `test:hub-local` 枚举 work 装配那一份 `/api`（`server/src/work-api.ts`，`boot-work.ts` 用的就是它）上注册的全部路由：没归类的、表里已经不存在的都失败。
- Hub 侧 `route-split.ts` 顺带补了两条不转发的：`/tasks/:id/handoff`（含 preflight，机器之间的接力不经 Hub）和 `/tasks/:id/runtime/computer/activate`（在本机屏幕上操作）。

### 6.3 桌面版的 NAVI_LOCAL_ONLY

隧道是**拨出**的，不开监听端口，所以 `NAVI_LOCAL_ONLY`（只听 127.0.0.1）下照样允许。`local-only.ts` 里「远程配对和访问密钥关掉」那一条不变，Hub 是另一条路，不经过它们。

### 6.4 本机能收紧什么（设置 → Hub）

| 开关 | 默认 | 说明 |
|---|---|---|
| 允许经 Hub 访问 | 开（绑定即开） | 关掉 = 断开隧道，但不解绑 |
| 终端与常用命令 | **关** | 打开后，经 Hub 能在本机执行任意命令 |
| 浏览本机目录（`/fs/browse`，加项目用） | 开 | 只能看到本机机主能看到的目录 |
| 修改执行器、供应商和 API key | 开 | 关掉后经 Hub 只能用，不能改 |
| 验收、合并、推送 | 开 | 关掉后这些只能在本机上点 |

**已实现**：开关和绑定一起存在本机库的 `hub_local_meta` 里，改了当场生效。**收紧连已经放进来的请求一起收**：身份闸只在请求进来那一刻核对开关，已经开着的终端输出、事件流不会因为开关变了自己停，所以关掉任何一项都换一条新隧道会话，旧会话上在途的请求随它结束，浏览器那头重连后照新开关核对（换会话的那一下 Hub 上会短暂看到本机不在线，一般不到一秒）。放宽不换会话。经 Hub 打不开时回 403，写明是哪个开关、去本机设置 → Hub 打开。开关管的路由见 `hub-local/route-table.ts` 的 `TERMINAL`、`FS_BROWSE`、`EXECUTORS`、`ACCEPT` 四组。

### 6.5 登录 Hub 代替逐台手机配对

- 手机浏览器直接打开 Hub 域名登录。
- 手机 app 的「连接」页加一种「Navi Hub」：填域名和个人密钥，Hub 发一个会话，app 以 `Authorization: Bearer <Hub 会话>` 访问。Hub 认这个头，转发前去掉。
- 本机原有的配对流程照常可用，只在局域网里用，经 Hub 不提供。

### 6.6 信任边界与告知

**Hub 的运营者在技术上能以任何用户的身份操作他的本机 Navi，并能看到全部流量**：

- TLS 在 nginx 上终止；
- Hub 发的页面代码也由运营者控制，所以浏览器和本机之间做端到端加密在这个架构下没有意义。

这一点要**如实告知**，不要包装成「安全」：

- **绑定前**，本机设置页显示一段固定的话：「绑定后，这台 Hub 的管理员（显示 Hub 地址和管理员名字）在技术上能以你的身份操作这台电脑上的 Navi，包括让 agent 在你的项目里改代码、跑命令，并能看到经过的所有内容。只绑定你信任的人运营的 Hub。」用户勾选确认后才能绑定。
- **本机留账**：经 Hub 来的写操作（建任务、回复、验收、改设置、开终端）记进本机的操作记录，标上「经 Hub · 账号名」。机主能看到「什么时候、经 Hub 做了什么」。
- 本机能收紧的权限见 6.4。最强的一档就是「关掉」，关掉后 Hub 什么也做不了。

**本机留账已实现**：`hub_local_audit` 表（`hub-local/audit.ts`），记经 Hub 来的写操作（POST/PUT/PATCH/DELETE）和被拒的请求，带时间、Hub 账号名、方法、路径、状态码、被拒的原因；只留最近 5000 条。本机设置页读 `GET /api/hub/audit`（经 Hub 不收）。放行的读不记：量太大，也不改本机任何东西。

## 7. 公网地址与飞书

- **飞书卡片深链和二维码指向 Hub**：**定为**本机绑定 Hub 后，「飞书深链地址」（`im_meta.options.publicBaseUrl`）默认改成 Hub 的地址；用户自己填过的，先问一次再改。卡片链接的形状是 `/?project=…&task=…`（`im/cards.ts:54`），Hub 发的页面认同样的参数，所以两种地址可以互换。
- **老用户迁移，已发出的链接不能失效**：
  - 改地址时，本机已经会重新渲染已发出的卡片（`im/routes.ts:158`），能改的卡片会自动换成新地址。
  - 改不了的老卡片仍指向老地址（Tailscale 或局域网的地址）。只要原来那条访问路径还在，就照常能打开，这件事 Hub 不管、也不破坏。
  - 设置页写明：「改成 Hub 地址后，已发出、飞书不允许再改的老卡片仍指向原地址；原地址停用后，那些老链接会打不开」。
- 配对二维码（`web/src/lib/pairing.ts:24`）用的是 `location.origin`。经 Hub 访问时不提供配对，所以不受影响。

**已实现**（`hub-local/feishu-link.ts`）：绑定后深链地址没填过的直接改成 Hub 地址，并照常重新渲染已发出的卡片；填过别的地址的不动，连接视图里 `feishuLink.pending` 为真，等用户在设置页答「改」或「不改」（`POST /api/hub/connection/feishu-link`）。**解绑时不改回去**：改回哪个地址说不清（原来的地址可能已经停用），已经指向 Hub 的卡片在 Hub 上登录后照样打得开；要改由用户自己在飞书设置里填。

### 飞书：Hub 不碰，不做共享机器人

- **每人继续用自己的企业自建应用**，飞书长连接和通道照旧在各自本机里。`/api/im/feishu/*` 的设置接口照常转给本机。Hub 不持有任何飞书应用、不存 App Secret、不建长连接。
- **不做共享飞书机器人，第一期、第二期都不做**（用户 2026-12-21 拍板）。理由是额度：飞书免费版的 API 调用额度按**租户**算，同一个企业下所有自建应用共用一份。一个公用机器人会把所有人的调用都压到运营者那一个租户上，人一多就先把运营者自己的额度用光；各用各的应用，额度落在各自的租户上，互不影响。

## 8. 离线

- **Hub 页面**：本机不在线时，Hub 不发前端，只发它自己的一页：「你的 Navi 不在线，上次在线是 12-21 16:07（版本 0.3.12）。在自己电脑上打开 Navi，它会自动连回来。」每 10 秒自动刷新。
- **已经开着的页面**：`/api/*` 回 503 `{ error, hubOffline: true, lastSeen }`。前端顶部显示同样一句话，连回来后自动消失，不弹 toast。
- **本机设置页**：
  - 隧道状态：已连接，或者正在连接（第几次、下次重试在几秒后）、被拒（绑定已失效，原因原文）、出错（原因原文，比如证书不受信、代理拒绝）；
  - 通道（Upgrade 或 WebSocket）、连上多久了、最近一次断开的原因。
- **`/api/health`**：`instance` 段加 `hub: { url, state, transport, since, lastError, webOnHub }`，照现有口径只对本机直连回答。桌面壳和 `npm run diagnose` 都能读到。
- **Hub 一侧已实现（第 14 节第 5 条）**：离线页在 `server/src/hub/web-pages.ts`，`/api/*` 的 503 在 `hub/forward-routes.ts`，回归 `test:hub-tunnel`。离线时已经开着的页面要懒加载的资源照发（按文件名在全部版本里找）。`/api/auth/state` 加了 `hub` 段（`bound`、`online`、`version`、`webHash`、`lastSeen`、`transport`、`since`、`webOnHub`、`hubVersion`），前端的离线横幅和版本提示读它。
- **本机掉线时通知本人：第一期不做。** 走飞书就要 Hub 持有应用，和上一节的决定冲突。只记一个不占飞书应用额度的办法进待办（第 16 节）。

## 9. 分期与验收标准

### 第一期：Hub 能用

**服务器侧：**

1. 交付 Navi 的 Linux 服务器版（x64 和 arm64）；`navi hub init / serve / invite / reset-admin / bindings / unbind / import-web / fetch-web` 这几条命令能用；按模板配 nginx 和 systemd 后，用域名能打开登录页。
2. 未 init 时，除本机直连并带一次性设置令牌外，一律拒绝。用 nginx 缺省配置（改写 Host、不带 XFF）实测，抢不到管理员。

**本机侧：**

3. 本机设置里能绑定、解绑；绑定前显示告知；隧道状态和出错原因能在设置页和 `/api/health` 看到。
4. 经 Hub 能完整用起来：任务列表、详情、回复、建任务、验收、Bot 对话、事件流实时更新、上传附件。终端默认不可用，打开开关后可用。

**安全与恢复：**

5. 本机返回的 HTML 和 SVG 经 Hub 只能下载，Hub 的回归测试覆盖。3.3 的第 1 条已单独修复。
6. 断线恢复：nginx 重启、Hub 重启、换网、睡眠唤醒后，30 秒内自动恢复，不用刷新页面。本机掉线后，有人在看时 Hub 在 10 秒内标出离线，没人在看时不超过 25 秒。解绑、换绑、停用账号后，已连着的隧道当场失效。
7. 版本对齐：本机升级后，Hub 自动拉取并改发新版本；下载失败时提示页给出离线导入命令；开发版有提示页。原型里这几条的测试要保留成正式回归。
8. 本机设置里「把这份前端传到 Hub」（5.5）：管理员输自己的密钥能传上去、页面随即改发；非管理员的密钥、停用账号的密钥都回 403 且不落盘；非管理员的设置页只有导出；重新构建后设置页那一行 20 秒内变成「Hub 上还没有这份前端」，导入后同样在 20 秒内消失。

**手机：**

9. 手机浏览器经 Hub 可用；手机 app 能「连接到 Hub」。

**第一期不做**：预览和一个账号绑多台（第二期做），`/mobile/app`、经 Hub 的接力、本机掉线通知（没排期），混用和共享飞书机器人（不做，见第 16 节）。

### 第二期

只有两项：

- **预览**：放到一个固定的 `preview.<域名>`（不按人分），沿用本机已有的预览 token 和 CSP。做法见第 13 节，部署时一次性要加的东西见 10.7。
- **一个账号绑多台本机**，页面上切换。

### 本机客户端的 Windows 行为（单列，第一期必须过）

- 桌面版默认 `NAVI_LOCAL_ONLY` 下能绑定、能连上。
- **系统代理**：Node 不读 Windows 的系统代理。桌面壳（Tauri）读出系统代理（WinINET 设置或 PAC 的结果）后用环境变量传进去，连接器支持 HTTP CONNECT 代理。走 CONNECT 后，升级请求在 TLS 里面，代理看不到。
- **会解密 TLS 的公司代理**：要信任系统证书库。Node 有 `--use-system-ca`（22.15+、23.8+）；连接失败时，设置页要写清是「证书不受信」，不能笼统说「连不上」。
- 睡眠唤醒（Modern Standby 下网卡可能一直在线）、换网、休眠后重连，都要在 Windows 真机（192.168.1.187）上实测。网卡变化检测用 `os.networkInterfaces()` 轮询，在 Windows 上也成立。
- 只有出站连接，不用加防火墙规则。这一点比局域网访问省事。

## 10. Navi 的 Linux 服务器版（无界面）

### 10.1 安装形态

- **发布包就是 Navi 的 Linux 服务器版**：`navi-<版本>-linux-x64.tar.gz` / `navi-<版本>-linux-arm64.tar.gz`。里面是 Navi 本身，和桌面版同一份 server 和前端，加自带的 node 和启动脚本：

  ```
  navi-<版本>/
    bin/navi             # sh 启动脚本:没设 NAVI_DATA_DIR 时设成 /var/lib/navi,再 exec "$DIR/../runtime/node" "$DIR/../app/server/dist/cli.js" "$@"
    runtime/node         # 自带的 Node（与桌面版同一个 NODE_VERSION，sha256 校验）
    app/server/dist  app/shared  app/web/dist
    web-builds/          # 预置的最近 5 个版本的前端产物（Hub 用法发页面用）
    templates/           # navi.service、nginx-navi.conf
  ```

  启动脚本给数据目录一个缺省值 `/var/lib/navi`，和 systemd 单元里写的是同一个。所以 `navi hub …` 这些管理命令不带 `NAVI_DATA_DIR` 也操作的是服务那份数据，不会因为数据目录默认跟着程序目录走而写到 `/opt` 底下（那里不可写，也不是服务读的那份）。桌面版和源码检出不经过这个脚本，不受影响。

  解开就能用，不需要 npm、git 和编译工具链。不带桌面壳、终端组件（node-pty）和浏览器自动化（playwright）。
- **两种多人用法都用这个包**，装法、systemd 单元、nginx 模板都一样，区别只在 init 时选哪种：

  | `navi hub init --workplace …` | 是什么 | 第一期 |
  |---|---|---|
  | `local`（缺省）：在各自电脑上干活 | Hub。服务器只当入口，活在各人本机上干 | **保证能用**，第 9 节的验收都按它 |
  | `server`：在这台服务器上干活 | 现在的多人模式 | 能装、能起、能登录，**不保证能干活**，缺的东西见下表 |

  `server` 用法第一期缺的东西和补法：

  | 缺什么 | 影响 | 第一期怎么补 | 以后（不在第二期） |
  |---|---|---|---|
  | agent CLI（claude、codex…） | 没法跑任务 | 管理员自己全局安装；各账号的 CLI 配置目录照现有多人模式隔离 | 不变，包里不会带 CLI |
  | git | 建项目、worktree、验收合并都要它 | `apt install git` | 不变 |
  | 终端（node-pty） | 网页终端和依赖它的功能不可用 | 没有补法：界面上灰掉终端入口，并写明「这个安装包不带终端组件」 | CI 里针对自带 node 编好 node-pty 放进包里，或做成可选组件 |
  | 浏览器自动化（playwright） | 依赖它的功能不可用 | 已是懒加载的可选依赖，缺了只是那几项功能报「未安装」；要用就在 `app/` 下自行装 | 视需要做成可选组件 |
  | systemd 收紧项 | 模板按 Hub 用法收紧（`ProtectHome`、只写数据目录），agent 碰不到用户代码 | 按自己放代码的位置放宽 `ReadWritePaths` 等 | 出一份 `server` 用法的单元模板 |

  `navi hub init --workplace server` 时逐项检查，缺什么当场打印出来，不拦着装。
- **Docker 镜像**：**定为第一期不出**，以后视需要再说，不排进第二期。理由：
  - 一份解开即用的压缩包加 systemd 已经满足「无界面、只有 SSH」。
  - 出镜像还要定数据卷、日志、升级、nginx 在容器内外怎么接，而用户的服务器上已经有 nginx。
  - 多维护一个发布物，就多一条要测的路径。
- **Hub 用法不需要**：agent CLI、git、node-pty（终端）、浏览器和 playwright。现在启动和 setup 里硬要这些的地方，盘点如下：

| 位置 | 现状 | Hub 用法下 |
|---|---|---|
| `server/src/routes.ts:69` → `terminal-routes` → `terminal.ts:2` 顶层 `import * as pty from "node-pty"` | **没有 node-pty 就起不来** | 改成首次开终端时才 `import()`。这也让 `server` 用法和桌面版在 node-pty 坏掉时还能起来；Linux 服务器版干脆不带 node-pty |
| `scripts/setup.mjs:48-82` 检查 `git --version` | 没有 git 就退出 | 发布包不走 setup：里面是现成产物 |
| `server/postinstall` → `prepare-node-pty.mjs` | 装依赖时要处理 node-pty | Linux 服务器版构建时用 `--omit=optional` 并排除 node-pty |
| `startClaudeModelRefreshLoop`（`main.ts` 监听之后） | 每 60 秒拉起一次 `claude`，失败就打日志 | 不启动 |
| `sweepPersonalNaviMcp`、`warmSkills` | 去问 CLI 和扫 CLI 配置目录 | 不启动 |
| `initializeServer` 里的 reattach、哨兵、验收门禁、回顾、调度器、飞书 | 按库里的任务恢复 | Hub 库里没有任务；这些模块整段不挂（项目和任务的路由也不挂，因为它们走转发） |
| playwright | 已是懒加载的可选依赖 | 不带 |
| `singleton.ts:526` 调 `lsof` | 失败时已降级为空列表 | 不变 |

  正式实现里，`main.ts` 按 `workplace === "local"` 只装配 Hub 需要的那一套，不在每个模块里加判断；`workplace === "server"` 照现在的多人模式装配。

  **已实现（第 14 节第 3 条）**：
  - 分叉点是 `server/src/assembly.ts` 的 `assemblyOf(mode, workplace)`：多人加 `local` 是 `hub`，其余一律是 `work`。
  - `boot-work.ts` 是原来 `main.ts` 里的那一整套，顺序不变；`boot-hub.ts` 只挂登录、账号和 health（`routes-core.ts`）。
  - node-pty 改由 `terminal-pty-module.ts` 在第一次开终端时 `require`。缺了它服务照常起，开终端回 503，并说清是缺终端组件。
  - `workplace` 字段由第 4 条加进了 `app_settings`，`main.ts` 读 `instanceConfig` 定装配；`NAVI_TEST_WORKPLACE` 开关已删，`test:server-assembly` 改成经 `navi hub init` 建 Hub。
  - 项目成员和项目邀请的路由（`auth/project-member-routes.ts`）从账号路由里拆了出来，只有 work 装配挂。
- 原来账号路由在停用账号时要停他的任务，会把整套任务模块间接加载进 Hub。第 4 条已把这一段拆到 `auth/suspend-work.ts`，只有 work 装配挂；Hub 停用账号时改为断开他那台本机的隧道。`test:server-assembly` 钉住 Hub 不加载 `runs.ts`。
  - Hub 的 `/api/health` 不报 `feishu` 和 `freeze` 两段：Hub 不连飞书，也不走重启冻结。
- 数据库仍用 `node:sqlite`（内置），没有原生模块。

### 10.2 只听本机

新增 `NAVI_LISTEN_HOST`，**只决定监听地址**，与 `NAVI_LOCAL_ONLY` 无关。`NAVI_LOCAL_ONLY` 同时关掉远程访问，Hub 不能用它。

- systemd 单元里设 `NAVI_LISTEN_HOST=127.0.0.1`。
- 实现在 `server/src/listen-host.ts`：`hostname = LOCAL_ONLY ? "127.0.0.1" : (NAVI_LISTEN_HOST || 默认)`。读完照例从 env 清掉，同 `local-only.ts`。
- 只收 `127.0.0.1` 和 `0.0.0.0`，写成别的拒绝启动，不悄悄退回监听全部网卡。原因：Navi 自己回连自己（给 CLI 的模型中继、MCP 登记、agent 通道、预览的宿主 API）一律走 `127.0.0.1`，监听 `::1` 或某张网卡的地址时这些全连不上。两个都设时以 `NAVI_LOCAL_ONLY` 为准，并打一行警告。

### 10.3 首次设置不靠网页向导

```
sudo -u navi /opt/navi/bin/navi hub init --admin 张三 --public-url https://navi.example.com
```

它做四件事：

1. 把实例定为多人，并记下在哪干活（`instanceMode=multi`；缺省 `workplace=local` 即 Hub，`--workplace server` 是在服务器上干活）；
2. 记下公网地址；
3. 建出管理员；
4. 打印一条一次性邀请链接 `https://navi.example.com/claim/<token>`。

管理员在自己电脑的浏览器里打开这条链接，领取密钥。

为什么要这样：

- 现在的首启向导认「本机直连」（`auth/routes.ts` `/auth/setup` 的匿名判断，`remote-access.ts` 的 `isLocalDirectOrigin`）。
- nginx 的缺省配置会把 Host 改写成上游地址，也不带 `X-Forwarded-For`。于是经它进来的公网请求，看起来和本机直连一模一样。
- 在还没设置的那段时间里，公网上任何人都可能抢先成为管理员。

规则：

- **没 init 之前，Hub 拒绝一切非本机直连的请求。**
- **本机直连也要带一次性设置令牌。** 因为光凭「看起来是本机直连」挡不住 nginx 缺省配置的情况。令牌在每次启动时随机生成，只打进日志：`journalctl -u navi | grep setup-token`。
- **备选：用 ssh -L 隧道在自己电脑上走网页向导**：

  ```
  ssh -L 14317:127.0.0.1:4317 你的服务器
  # 再在自己电脑浏览器打开 http://localhost:14317/?setup=<日志里的令牌>
  ```

  经 sshd 转进来的连接来自 127.0.0.1、`Host` 是 `localhost:14317`、不带转发头，是真正的本机直连。加上令牌，即使 nginx 配错了也抢不走。

**已实现（第 14 节第 4 条）**，在 `server/src/auth/setup-token.ts`，回归测试 `test:hub-accounts`。实现时补定和发现的几处：

- **「Linux 服务器版」的判据是经 `navi serve` 起**（`server/src/server-edition.ts`）。桌面版、源码检出直接起 `dist/index.js`，不受影响，首启向导照旧只认本机直连。
- 令牌的带法：
  - 请求头 `x-navi-setup-token`；
  - 或者浏览器打开 `/?setup=<令牌>`，Navi 会换成一个关掉浏览器就失效的 cookie。页面后续的请求不带参数，靠这个 cookie。
- 令牌设置成功一次就作废，要再用得重启拿新的。日志里只在还用得上时才打：模式没定，或者多人实例还没有能登录的管理员。
- **原设计漏了一个同类的洞，已一并堵上**：`init` 之后、管理员领链接之前，库里「一个能登录的人都没有」。现有首启向导把这种状态当成「转换崩在半路」，对匿名开放「补做」那一档（`auth/routes.ts` 的 `resuming`），还会把那个管理员的密钥重新发给来人。经 nginx 缺省配置进来的公网请求在这里也认作本机直连，所以 init 之后照样抢得到管理员。堵法：
  - Hub 没有网页向导：`needsSetup` 恒为 false，`/auth/setup` 一律回 409，丢了密钥走 `navi hub reset-admin`；
  - Linux 服务器版上，「补做」那一档同样要令牌（`/auth/setup/preflight` 同理）。这一条管的是 `--workplace server` 的实例。模式定了之后的正常转换（已认出的机主把自用转多人）不要令牌，照常要管理员身份。

### 10.4 常驻运行

单元模板：`hub/templates/navi.service`（发布包里在 `templates/navi.service`）。它用专用系统用户 `navi`，安装目录 `/opt/navi`，数据目录 `/var/lib/navi`（经 `NAVI_DATA_DIR`），设了 `PORT=4317`、`NAVI_LISTEN_HOST=127.0.0.1`、`Restart=always`，日志进 journald，并开了 `ProtectSystem=strict` 等收紧项。

```
# 安装
sudo useradd --system --home-dir /var/lib/navi --shell /usr/sbin/nologin navi
sudo install -d -o navi -g navi -m 0700 /var/lib/navi
sudo tar -xzf navi-0.4.0-linux-x64.tar.gz -C /opt && sudo ln -sfn /opt/navi-0.4.0 /opt/navi
sudo cp /opt/navi/templates/navi.service /etc/systemd/system/ && sudo systemctl daemon-reload
sudo -u navi NAVI_DATA_DIR=/var/lib/navi /opt/navi/bin/navi hub init --admin 张三 --public-url https://navi.example.com
sudo systemctl enable --now navi
# 启停、日志、健康检查
sudo systemctl restart navi    # stop / start / status 同理
journalctl -u navi -f
curl -s http://127.0.0.1:4317/api/hub/health    # {"ok":true,"tunnels":3,...}
curl -sI https://navi.example.com/              # 经 nginx 的整条链路
```

### 10.5 日常管理

- **平时**：建账号、停用、解绑本机，都由管理员在自己的浏览器里经域名操作。
- **兜底**：网页进不去时，用服务器上的命令救回来。这几条命令直接操作数据库文件，口径同 `/auth/recovery-hint` 和 `scripts/navi-admin.mjs`：能碰到数据库文件的人本来就拥有一切，给他一条正门不削弱任何东西。

```
navi hub invite <名字>          # 给某人发新的邀请链接（他的旧密钥作废）
navi hub reset-admin            # 给管理员发新的领取链接
navi hub users                  # 列出账号与状态
navi hub bindings               # 列出 账号 ↔ 本机指纹 ↔ 上次在线
navi hub unbind <账号|指纹>      # 解除绑定，在线的隧道当场断开
```

除了 `init`，服务跑着的时候也能直接执行，不用先停服务（和 `navi-admin.mjs` 一样，每次请求都现读库）。`init` 改的是实例模式，要先停服务，见 2.4。

**已实现（第 14 节第 4 条）**：`init`、`invite`、`reset-admin`、`users`、`bindings`、`unbind`，本体在 `server/src/hub/cli-commands.ts`。实现时补定的几处：

- `invite` 只给已有账号发链接，不建新账号（建账号在网页上）。停用的账号拒绝，先在网页上恢复。
- `reset-admin [名字]` 不写名字时挑最早建的、没停用的管理员。所有管理员都被停用时，把最早的那个顺带恢复，并且明说（同 `navi-admin.mjs`）。
- `unbind` 认账号名、完整指纹或至少 8 位的指纹前缀；短指纹的连字符照抄也认。删的时候按「这台机器在这个账号名下」一起作条件：列出来到删之间这台机器被换绑给了别人，就不动它、照实说（网页上解绑同理）。
- `/auth/recovery-hint` 在 Linux 服务器版和 Hub 上答 `navi hub reset-admin`：包里没有 `scripts/navi-admin.mjs`。
- **「在线的隧道当场断开」跨进程时要隧道那一层配合**：命令行是另一个进程，通知不到服务。所以第 5 条的隧道每次握手、每次心跳都要拿 `activeBindingOf` 再核一遍，查不到就断。同进程里的解绑（网页上解绑、换绑顶掉旧的、停用账号）另有即时通知 `onBindingsRevoked`。见 `server/src/hub/bindings.ts` 顶部。

### 10.6 升级与前端产物

- **Linux 上没有自动更新。**
  - **压缩包安装**：解开新版本，改 `/opt/navi` 软链，然后 `sudo systemctl restart navi`。回滚就是把软链指回去。
  - **源码检出**（不推荐用于服务器）：`npm run upgrade` 照常可用。但它依赖 git 和 npm，这和「服务器不装 git」矛盾，所以只适合本来就有 git 的服务器。
- **各版本前端产物**：
  - Hub 按需从发布地址下载（5.3）。
  - 下载不了就离线导入：

    ```
    scp navi-web-0.4.1.tar.gz 服务器:/tmp/
    ssh 服务器 'sudo -u navi /opt/navi/bin/navi hub import-web /tmp/navi-web-0.4.1.tar.gz'
    ```

  - 也可以预先拉取：`navi hub fetch-web 0.4.1`。
  - 发布包自带最近 5 个版本的产物，升级时顺带补齐。
  - 管理员自己构建的开发版，在他电脑上的本机设置里点「把这份前端传到 Hub」（5.5），不用 scp。

### 10.7 第二期开预览时，一次性要加的东西

预览放在固定的 `preview.<域名>`（第 13 节）。开的时候只动这一次，以后加人不再碰 DNS、证书和 nginx：

1. **DNS**：加一条 `preview.navi.example.com`，指向同一台服务器（A/AAAA 记录，或 CNAME 到主域名）。
2. **证书**：把 `preview.navi.example.com` 加进现有证书，一张证书两个名字：

   ```
   sudo certbot certonly --nginx --expand -d navi.example.com -d preview.navi.example.com
   ```

3. **nginx**：在 `/etc/nginx/conf.d/navi.conf` 里加一个 server 块，第二期会并进模板：

   ```nginx
   server {
       listen 443 ssl http2;
       server_name preview.navi.example.com;
       ssl_certificate     /etc/letsencrypt/live/navi.example.com/fullchain.pem;
       ssl_certificate_key /etc/letsencrypt/live/navi.example.com/privkey.pem;
       client_max_body_size 64m;
       location / {
           proxy_pass http://navi;
           proxy_http_version 1.1;
           proxy_set_header Host $host;
           proxy_set_header X-Forwarded-For $remote_addr;
           proxy_set_header X-Forwarded-Proto https;
           proxy_set_header Upgrade $http_upgrade;          # HMR 要 WebSocket
           proxy_set_header Connection $navi_connection;
           proxy_buffering off;
           proxy_read_timeout 1h;
       }
   }
   ```

4. **Navi**：`navi hub set preview-url https://preview.navi.example.com`，然后 `sudo systemctl restart navi`。没设这一项时，Hub 照第一期的做法不提供预览。

## 11. GitHub 打包要不要加 Linux 版本

**要加，加的是 Navi 的 Linux 服务器版**（10.1），不叫 Hub 包：Hub 只是装好后的一种设置。Linux 桌面版这期不做，没有需求，桌面版只有 mac 和 Windows。

- `release.yml` 新增 `build-linux` job，矩阵为 `ubuntu-24.04`（x64）和 `ubuntu-24.04-arm`（arm64）。
  - 复用 `desktop/shared/runtime-bundle.mjs` 的「下载 Node 并校验 sha256、复制产物」那一套，但不带 node-pty 和 playwright。
  - 出 `navi-<版本>-linux-<arch>.tar.gz`，附 `.sha256`。
  - 在一个干净的容器里做冒烟：解开，`navi hub init`（两种 `--workplace` 各一遍），启动，`curl` 健康检查。
- **前端产物包** `navi-web-<版本>.tar.gz` 只打一次，用发布签名密钥签。它随同一个 Release 发出，Hub 用法下按版本来下载。
- `publish` job（`desktop/shared/release-together.mjs`）把这几个新文件一起放进 Release。Sparkle 和 Windows 的更新通道不受影响。
- 本机用户没有新东西要装：桌面版和源码检出都只是多了「绑定 Hub」这一项设置。

## 12. 原型

- `hub/proto/hub.mjs`：Hub 本体，包括登录、绑定、隧道接入、`/api` 转发、按版本发页面，以及管理命令。
- `hub/proto/hub-tunnel.mjs`：隧道注册、心跳、转发和响应头那道闸。
- `hub/proto/local.mjs`：本机连接器（绑定、拨号、退避、网卡变化、睡眠检测）和一个假的 Navi。
- `hub/proto/web-store.mjs`、`pack-web.mjs`：前端产物的打包、签名、导入、按指纹发。
- `hub/proto/ws.mjs`：WebSocket 分帧，以及给 TLS socket 包的那层 Duplex。
- `hub/proto/identity.mjs`：机器身份、握手签名和绑定签名。
- `hub/proto/test/`：Linux 容器验证（Dockerfile、夹具、探针、功能检查、驱动）。`last-run.txt` 是最近一次的完整输出。`store-check.mjs` 是产物仓库的单机检查（缓存、并发导入、来源合并），驱动在容器里先跑它，也可以直接 `node hub/proto/test/store-check.mjs`。

在本机直接跑的冒烟（不经 nginx）：

```
cd hub/proto
node pack-web.mjs --gen-key /tmp/rel.pem /tmp/rel.pub
# Hub 的服务和管理命令必须用同一个数据目录，所以先 export
export HUB_DATA=/tmp/h HUB_PUBLIC_HOST=localhost HUB_PORT=18080 HUB_RELEASE_PUBKEY_FILE=/tmp/rel.pub
node hub.mjs serve &
node hub.mjs add-user alice    # 打印密钥；登录后 POST /_hub/bind-code 拿码
# 本机那一侧用另一个终端
export HUB_URL=http://127.0.0.1:18080 HUB_PUBLIC_HOST=localhost LOCAL_DATA=/tmp/l
node local.mjs bind <码>
node local.mjs run
```

原型只是验证用的独立小程序，**不会发布，也不是正式实现的骨架**；正式实现做进 Navi 的 server，随 Linux 服务器版和桌面版一起发。有几处和正式实现不一样：

- Hub 自己的接口在原型里挂在 `/_hub/*`（`/_hub/login`、`/_hub/bind-code`、`/_hub/state`、`/_hub/healthz`），正式实现放进 `/api/hub/*`、并复用 `/api/auth/*`。隧道仍是 `/_hub/tunnel*`，nginx 模板按它写；

- 账号用的是一个 JSON 文件，正式实现复用多人模式的库。这份文件读改写之间没有跨进程锁：服务和管理命令同一时刻都在写时，后写的会盖掉先写的（丢一个刚建的账号或一次登录）。原型只保证临时文件按进程分开、不会互相 rename 掉，并在写之前先重读；正式实现由 SQLite 事务串行，没有这个问题；
- 本机侧是假 Navi，正式实现是进程内派发到 Hono；
- 原型没做路由分类、真人动作凭据和页面 CSP 的 hash。

## 13. 预览（第二期，已定案）

- 预览要跑本机 dev server 输出的任意 HTML 和 JS，还要 WebSocket（HMR）。放在 Hub 的主域名下，就违背第 3 节。
- **定为**用一个**固定的**独立域名 `preview.<域名>`，例如 `preview.navi.example.com`，不按人分子域名（用户 2026-12-21 拍板）。
  - 路径里带本机已有的预览 token，这个 token 已经按任务、服务和用户授过权（`preview-proxy.ts`）。
  - Hub 只把这个域名上的请求按 token 归到对应的本机，再经隧道转过去，也走 HTTP/2 的扩展 CONNECT 或单独一条 WebSocket 流。
  - 这个域名不种 Hub 的登录 cookie，凭 token 访问。
- 代价：DNS 多一条记录，证书多一个名字，nginx 多一个 server 块，各加一次，以后加人不再动。具体要加什么见 10.7。
- 第一期不做：`/api/tasks/:id/preview/open/*` 经 Hub 来时本机回 409，界面藏掉预览入口（3.1）。

## 14. 拆任务（已拍板，待派）

按依赖排序，都建在一个集成分支上。只列第一期；第二期的两项等第一期合入再拆：

1. **（与 Hub 无关，可以立刻派）** 修同源 SVG 的 XSS（3.3 第 1 条），顺带查 `/api/open-local` 的 GET 跨站和 `/review` 的转义。
2. **构建版本身份**：构建完成后算出 `web/build-manifest.json`（放在 `web/dist` 外面）、`/api/health` 报版本和指纹、发页面的一方给 `index.html` 盖指纹 meta（前端不编进指纹，见 5.1）、本机升级后的「刷新」提示。
3. **server 装配拆分**：node-pty 改成懒加载；`main.ts` 按 workplace 装配；`NAVI_LISTEN_HOST`；`navi` 命令行入口（`server/dist/cli.js`，`navi hub …` 子命令挂在它下面）。
4. **Hub 账号层**：`workplace` 字段、模式转换规则（2.4）、`navi hub init`（含 `--workplace server` 的缺件检查）、设置令牌、管理命令、`/api/hub/*`。
5. **（已实现，回归 `test:hub-tunnel`、`test:hub-web-store`、`test:hub-web-pages`）Hub 转发与产物仓库**：接口分流、响应头的闸、页面 CSP、真人动作凭据、离线页、产物下载和导入（已发布的不改不删、来源只增，5.2）、管理员上传接口 `/api/hub/web-builds`（5.5，只认管理员的个人密钥）、自编译产物的留存（按 30 天没人请求清理）。
6. **（已实现，回归 `test:hub-local`）本机连接器**：绑定（含告知）、隧道、本机路由分类和它的回归测试、权限开关、设置页状态、操作留账、`/api/health` 的 hub 段、前端变了就重报指纹、打包上传和导出前端包（5.5）、绑定后改飞书深链地址（第 7 节）。
7. **前端**：本机设置 → Hub 整页（绑定告知、状态、开关、上传和导出、深链改址的询问）、Hub 离线横幅、版本提示、3.2 的四处加固、经 Hub 时藏掉不提供的入口（预览、配对、终端开关提示）。
8. **发布**：`build-linux` job 出 Navi 的 Linux 服务器版 `navi-<版本>-linux-x64/arm64.tar.gz`（带 `templates/navi.service`、`nginx-navi.conf`）、`navi-web` 产物包和签名、release-together 带上新文件。
9. **手机 app**：「连接到 Hub」。
10. **Windows 本机行为**：系统代理、系统证书、真机实测（9 节单列那一项）。

## 15. 拍板记录（用户 2026-12-21）

1. **2.1**：同意。Hub 记成 `instanceMode=multi` + `workplace=local`，不新加模式。
2. **2.4**：同意。只有空的多人实例才能改成 Hub；自用实例不能改；第一期改了不能改回。
3. **3.1、13**：同意。第一期经 Hub 不提供预览；第二期用一个固定的 `preview.<域名>`，不按人分。DNS、证书、nginx 各加一次，以后加人不再动（10.7）。
4. **5.2、5.5**：同意。只发官方签名包；开发版只有管理员显式导入才收，Hub 绝不自动收本机的前端。另加本机设置里的「把这份前端传到 Hub」：管理员本人、以管理员身份认证，效果等同 `import-web --allow-unsigned`。
5. **5.4**：同意。最多兼容落后 10 个版本。
6. **6.1**：同意。第一期一个账号只绑一台本机。
7. **6.4**：同意。经 Hub 时终端默认关，其余默认开。
8. **7**：同意。绑定 Hub 后飞书深链默认改指 Hub；用户自己填过的，先问。
9. **10.1**：同意。第一期不出 Docker 镜像。
10. **10、11**：Linux 包叫 Navi 的 Linux 服务器版 `navi-<版本>-linux-<arch>.tar.gz`，不叫 Hub 包；第一期只保证 Hub 用法。
11. **飞书**：不做共享飞书机器人，第一期、第二期都不做，理由是额度（第 7 节）。
12. **分期**：混用不做，只保留「转发按账号判断」（2.3）。第二期只剩预览和一个账号绑多台本机。

## 16. 不做的和只记待办的

**不做：**

- 混用（2.3）。
- 共享飞书机器人（第 7 节）。

**待办，不进第一期、也不在第二期：**

- **本机掉线通知本人。** 不占飞书应用额度的办法：用户在 Hub 账号里填一个自己群里的**自定义机器人 webhook**，Hub 发现他的本机掉线超过几分钟就往这个 webhook 发一条。自定义机器人是群里的 webhook，不是自建应用，不走应用的 API 额度。
- `server` 用法（在服务器上干活）的完整支持：终端组件编进包里、浏览器自动化做成可选组件、一份 `server` 用法的 systemd 单元模板（10.1）。
- Docker 镜像（10.1）。
- 经 Hub 的 `/mobile/app` 和接力。
