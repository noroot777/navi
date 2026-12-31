# 发布 iOS 版到 TestFlight

要一台装了 Xcode 的 Mac 和付费的 Apple 开发者账号（99 美元一年的那种；免费的个人团队只能装到自己手机上，7 天过期）。

## 第一次

1. 在 [App Store Connect](https://appstoreconnect.apple.com) 登记这个应用：「App → + → 新建 App」，平台 iOS，套装 ID 选 `dev.navi.mobile`。列表里没有就先去 [Identifiers](https://developer.apple.com/account/resources/identifiers/list) 注册它，勾上「Push Notifications」。
2. 让这台 Mac 能替你签名，二选一：
   - 在「Xcode → Settings → Accounts」登录那个付费账号；
   - 或者在「App Store Connect → 用户和访问 → 集成 → App Store Connect API」建一把 **管理（Admin）** 权限的密钥，下载 `.p8` 文件（只能下一次）。
3. 建 `~/.config/navi/ios-release.json`。团队编号在 [会员资格](https://developer.apple.com/account#MembershipDetailsCard) 那一页，10 位。登录了 Xcode 的只填 `teamId`：

   ```json
   {
     "teamId": "XXXXXXXXXX",
     "keyId": "密钥 ID",
     "issuerId": "Issuer ID",
     "keyPath": "~/.config/navi/AuthKey_密钥ID.p8"
   }
   ```

   这份配置和密钥都不要放进仓库。

## 包里的两个部分

应用 `dev.navi.mobile` 里嵌着一个通知扩展 `dev.navi.mobile.push`：通知送到手机时，由它解开内容再显示。两个都要签名。

**一般不用在苹果后台做什么**：打包时 Xcode 会自己注册这个新的标识、做好描述文件（登录的账号或密钥要有管理权限）。它报「No profiles for 'dev.navi.mobile.push'」时，去 [Identifiers](https://developer.apple.com/account/resources/identifiers/list) 手动注册一个 App ID，类型选 App，标识填 `dev.navi.mobile.push`，什么能力都不用勾，再打一次。App Store Connect 里不用另建应用。

第一次带着它发布时，还要在 App Store Connect 改一次隐私标签（「App 隐私」）：通知经推送中转时，中转会记下推送令牌。选「设备 ID」，用途「App 功能」，不与用户身份关联，不用于追踪。内部测试不检查这一项，外部测试和上架前要改好。

## 推送密钥

苹果只让应用所在团队的密钥给它发通知。发布者把密钥配在自己的 Hub 上，再打开转发，别人自建的 Hub 就不用密钥（怎么开见 [docs/hub-deploy.md](../docs/hub-deploy.md) 第 12 节）。它和上面上传用的那把不是一回事，做一次就行：

1. 在开发者网站的 [Keys](https://developer.apple.com/account/resources/authkeys/list) 点「+」，起个名字，勾上「Apple Push Notifications service (APNs)」。点它旁边的 Configure，环境选「Sandbox & Production」，这样 Xcode 直接装的和 TestFlight 的都收得到。
2. 建好后下载 `AuthKey_XXXXXXXXXX.p8`，只能下一次。文件名里那 10 位是 Key ID；Team ID 就是上面的 `teamId`。
3. 用管理员账号打开 Hub 的网页，在「我的账号 → 手机通知」那一行的菜单里点「用自己的推送密钥」，选这个文件，填 Key ID 和 Team ID。

密钥要和应用属于同一个团队：别的团队的密钥，苹果不让给这个应用发。

然后在手机的「设置 → 通知」打开，回到 Hub 的那一页就能给这部手机发一条测试。

## 每次

```bash
npm run release:ios
```

版本号在 Xcode 里改（Navi → General → Version）；构建号按时间自动给，不用管。传完等十几分钟，在 App Store Connect 的 TestFlight 里把自己加进内部测试，手机上用 TestFlight 装。内部测试不用审核。

包里带着推送能力（`ios/Navi.entitlements`）。文件里写的是 development，导出时 Xcode 换成 production；签出来没带上的话，脚本会停下，不上传；没有通知扩展、扩展和应用没签在同一格钥匙串上也一样，那样通知都看不到内容。

不上传、只在本机出 ipa：`npm run release:ios -- --no-upload`。没有账号、只想确认正式包打得出来：`npm run release:ios -- --unsigned`。

每次的包和日志在 `~/Library/Caches/navi-ios-release/`。
