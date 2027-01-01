# Navi iOS 应用

SwiftUI 写的原生应用，要 iOS 18 以上：看任务列表和会话、新建和运行任务、回复、答问题（都能带图片和文件）、派审查和预约审查、看审查结论并按意见修复、归档；跟你的 Bot 对话，看它派出去的任务。

它自己不跑任何东西，只连你自己的 Navi。

## 连上自己的 Navi

打开应用，填一个地址：

| 你的情况 | 填什么 | 接着 |
|---|---|---|
| 手机和电脑都装了 Tailscale | 电脑的 Tailscale 地址或机器名，如 `100.92.1.2`、`mac-mini` | 在电脑上点「允许」 |
| 手机和电脑在同一个 Wi-Fi | 电脑的局域网地址，如 `192.168.1.5` | 在电脑上点「允许」 |
| 自己部署了 Hub（见 `docs/hub.md`） | Hub 的网址，如 `navi.example.com` | 填你在 Hub 上的 key |

端口是 4317 时不用写。也可以在电脑上打开「设置 → 默认规则 → 远程访问 → 扫码添加」，用「扫码连接」扫一下。

用 Mac / Windows 桌面版时，电脑上要先打开「设置 → 桌面应用 → 允许其他设备访问」。

局域网里的 http 不加密，只在信得过的网络里用；别把 4317 端口直接开到公网上，出门用 Tailscale 或 Hub。

## 通知

经 Hub 连接时，任务完成、失败、等你回复，还有 Bot 说完了，都能弹系统通知，手机锁屏、应用关着也收得到。在手机的「设置 → 通知」打开，一次管你名下所有电脑。

Hub 不用配什么。通知由你的 Hub 加密，经推送中转和苹果送到手机，只有这部手机解得开；经过谁、谁看得到什么见 [PRIVACY.md](PRIVACY.md)。直连电脑的没有通知。

## 开发

用 Xcode 打开 `ios/Navi.xcodeproj` 直接跑，没有要装的依赖。装到自己手机上，先在「Signing & Capabilities」里选自己的团队；这一处只对你这台电脑有用。

用免费的个人团队装到手机上时，苹果不给推送能力，会签不过：在「Signing & Capabilities」里删掉 Push Notifications，别的照常能用。

自己编译、用自己团队签的应用经不了推送中转：它的密钥只管官方那个应用。要通知就把工程、`Info.plist` 和两份 `.entitlements` 里的 `dev.navi.mobile` 全换成自己的包标识，在自己的 Hub 上配自己的推送密钥（[RELEASE.md](RELEASE.md#推送密钥)）。

不经苹果、在模拟器里试一条通知：先在应用里打开通知，再 `xcrun simctl push <模拟器> dev.navi.mobile 内容.json`，内容的形状见 `docs/hub.md` 17.5。它不经过通知扩展，封着的内容只会显示那句「有新通知，打开 Navi 查看」。

模拟器里的包也要签名（本机签名即可，Xcode 默认就是），不签名的写不进钥匙串，每次打开都得重新连。

加文件不用动工程：`App/`、`Core/`、`Shared/`、`Push/` 里有什么就编什么。

```bash
npm run test:ios      # 在仓库根跑：规则和发布脚本，不起模拟器
```

第一条是 `ios/scripts/test-core.mjs`：同一批样本先用电脑端的 TypeScript 算出答案，再让 Swift 照着对。哪边改了任务状态、会话格式、智能水平这些规则，另一边没跟上就会红。

## 发布到 TestFlight

见 [RELEASE.md](RELEASE.md)。

## 代码在哪

```
Core/   不碰界面的部分，能在 Mac 上直接测
  Address / Connecting    随手写的地址 → 该试哪几个网址；找到它、看它怎么认人、拿到凭证
  Connection              一次连接：直连一台，或者经 Hub 看名下的某一台
  Desk                    正看着的那台电脑上的东西；换一台就换一个，旧的在途应答写不进新的
  HTTP / API / Models     请求和形状；经 Hub 的请求都带着是哪一台
  Notifier / Relay / PushNote   在 Hub 和推送中转上登记、注销这部手机；一条通知指着哪台电脑上的哪条任务、哪个 Bot 的对话，开着应用时弹不弹
  TaskAttention           一条任务现在怎么说，和电脑侧栏同一套判据（shared/src/task-look.ts）
  Lineage                 谁派了谁：子任务几条、名下怎么样，和电脑侧栏同一套规则（web/src/lib/dispatchTree.ts）
  TaskTree                列表怎么排、怎么收起；派出去的收在派它的那条下面
  ProjectAvatar / AvatarArt / AvatarIcons   项目头像的六种画法，规则和电脑同一套（web/src/workspace/projectAvatarRules.ts）；图标由 scripts/avatar-icons.mjs 生成
  AvatarAlbum             仓库图标、上传的图、Bot 的脸：每次连接一本，按账号和版本存在手机上，换了才重拉
  ProjectBoard            哪些项目有事、哪些久未动静收起来，和电脑窄栏同一套规则（web/src/workspace/railModel.ts）
  ReviewEntry / ReviewBoard   派审查、预约、按意见修复：此刻能不能点（同 web/src/free-workflow/reviewEntry.ts）；派出去、没回音时怎么核对
  Transcript / Conversation / Markdown   会话原文 → 一段段能画的
  Bot / Bots              有哪些 Bot、谁在干活、谁说完了还没看，和电脑窄栏同一套规则；看过的记在电脑那份已读里
  BotInput                Bot 对话里才有的几样：派出的任务回来了、定时到点、上下文切了一刀、话里提到的任务、@ 执行器
  BotFaces                拼头像用的几张脸，由 scripts/bot-faces.mjs 从电脑端的 SVG 生成
  Process / ProcessSteps  执行过程：每一回合哪几行、摆在哪儿、怎么说都由电脑算好（server/src/task-process/），点开再取一页步骤
  Picture / Upload / Tray 附件：图片先转好压好、去掉位置，再一个个传；传完才算数；原件归那份草稿，换了连接再回来还在
  Attachment              从会话原文里认出附件，取回来存成临时文件，看过的不再取；换电脑、换人各存各的
App/    界面
  AppModel                现在连着哪儿；点了通知去哪儿
  Vault                   钥匙串里的地址、凭证和通知登记
  ApplePhone              苹果那边的通知接口：权限、令牌、点了哪条
  HomeView / TaskView     列表每 5 秒拉一次，任务页每 3 秒拉一次；没有长连接
  BotView                 跟 Bot 的对话、它派出去的任务；会话和输入用的就是任务页那一套
  BotFace / TaskMentions  抽屉里的 Bot、任务页上「谁派的」；话里提到的任务
  TalkPage                任务页和 Bot 对话共用的那一页：会话、步骤、回到最新
  Talk                    任务页上的会话：只画屏幕附近的几段，别的留着量好的高度
  ProcessView / StepGround   执行过程的那一行和点开的步骤；步骤停在哪儿，收走再画、前面接上、后面变多都不挪
  ProjectDrawer / ProjectRows / ProjectPage   左边的抽屉、里面的项目、新建任务时选项目
  AvatarPainter           仓库里的 SVG 当不可信内容，在关了脚本和网络的网页里画成图
  TaskHead                任务页的标题那一块，手一滑收进顶栏；什么时候收、什么时候放在 Core/HeadRule
  TaskRow / SubtasksView  任务的那一行，列表和「子任务」里是同一个
  AttachButton / AttachmentViews   输入框旁的加号、要发的那一排、消息里的附件，几处共用
  ReviewSheet / ReviewRounds   派审查的表单；会话底下历轮的结论
  TapAway                 点输入框以外的地方收键盘，挂在根上管所有页
Shared/ 应用和通知扩展各编一份的
  Seal                    解开封着的通知，和那把私钥
Push/   通知扩展：弹出来之前解开内容
Tests/  Core 和 Shared 的测试
```

团队任务、讨论任务在电脑上已经停用，手机上只看得到调度者的会话和讨论的发言；每个执行者自己的输出、讨论的分轮记录和结论要到电脑上看。
