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

## 推送密钥

手机通知由 Hub 发，Hub 要有你的推送密钥。它和上面上传用的那把不是一回事，做一次就行：

1. 在开发者网站的 [Keys](https://developer.apple.com/account/resources/authkeys/list) 点「+」，起个名字，勾上「Apple Push Notifications service (APNs)」。点它旁边的 Configure，环境选「Sandbox & Production」，这样 Xcode 直接装的和 TestFlight 的都收得到。
2. 建好后下载 `AuthKey_XXXXXXXXXX.p8`，只能下一次。文件名里那 10 位是 Key ID；Team ID 就是上面的 `teamId`。
3. 用管理员账号打开 Hub 的网页，在「我的账号 → 手机通知」点「配置」，选这个文件，填 Key ID 和 Team ID。

密钥要和应用属于同一个团队：别的团队的密钥，苹果不让给这个应用发。

然后在手机的「设置 → 通知」打开，回到 Hub 的那一页就能给这部手机发一条测试。

## 每次

```bash
npm run release:ios
```

版本号在 Xcode 里改（Navi → General → Version）；构建号按时间自动给，不用管。传完等十几分钟，在 App Store Connect 的 TestFlight 里把自己加进内部测试，手机上用 TestFlight 装。内部测试不用审核。

包里带着推送能力（`ios/Navi.entitlements`）。文件里写的是 development，导出时 Xcode 换成 production；签出来没带上的话，脚本会停下，不上传。

不上传、只在本机出 ipa：`npm run release:ios -- --no-upload`。没有账号、只想确认正式包打得出来：`npm run release:ios -- --unsigned`。

每次的包和日志在 `~/Library/Caches/navi-ios-release/`。
