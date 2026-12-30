# Navi 手机端（Expo 版）

Expo（SDK 57）/ React Native 写的那一版。**iPhone 上装的是 [`ios/`](../ios/README.md) 里的原生应用**；这一版留着给两处用：电脑上从 `/mobile` 打开的手机预览（导出成网页），以及以后的 Android。

连接方法和原生应用一样，见 [`ios/README.md`](../ios/README.md)。

## 开发

`mobile/` 不在根目录的 npm workspaces 里，依赖单独装：

```bash
cd mobile
npm install
npm run ios          # 生成原生工程、编译、装进模拟器，之后改代码即时生效
npm run start        # 原生部分没变时，只起 Metro
```

原生工程（`mobile/ios`）由 `expo prebuild` 按 `app.json` 生成，不入库；要改权限说明、图标这些，改 `app.json`。

模拟器里的包也要签名（本机签名即可，Xcode 默认就是），不签名的写不进钥匙串，每次打开都得重新连。

检查：

```bash
npx tsc -p tsconfig.json --noEmit
npm run test:connect             # 其余 test:* 见 package.json
npm run build:mobile             # 在仓库根跑：导出网页版，电脑上从 /mobile 预览
npm run verify:mobile            # 在仓库根跑：类型 + 导出 + 真浏览器点一遍
```

## 代码在哪

```
src/app/          一个文件一页：index 列表、task/[id] 任务、new 新建、connect 连接、settings 设置、groups 分组、machines 换电脑
src/components/   界面
src/lib/
  address.ts        随手写的地址 → 该试哪几个网址
  connect.ts        连接的每一步：找到它、看它怎么认人、拿到凭证
  config.ts         现在连着哪一台；凭证在钥匙串（secretStore）
  request.ts        走当前连接的请求只有这一个出口；换了连接，在途的应答作废（freshness.ts）
  api.ts            接口
  data.ts           每 5 秒拉一次列表，会话页另外每 3 秒拉一次；没有长连接
  statusLine.ts     一条任务现在怎么说，判据和电脑上的侧栏是同一份（shared/src/task-look.ts）
```

共享类型和判据来自 `@navi/shared`，它是指到 `../shared` 的软链接，Metro 直接编它的源码。
