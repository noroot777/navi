# 部署 Navi 的 Linux 服务器版

给只有 SSH 的 Linux 服务器装一份多人模式的 Navi。两种用法装法完全一样，只在首次设置时选：

- **Hub**（缺省）：大家在各自电脑上干活，这台服务器只当入口。设计见 [hub.md](hub.md)。
- **在这台服务器上干活**：现有的多人模式。第一期能装、能起、能登录，**不保证能干活**（服务器上要自己装 agent CLI 和 git，包里不带终端组件，见 hub.md 10.1）。

下面的命令以 `0.4.0`、x64、域名 `navi.example.com` 为例，换成自己的。

## 1. 要准备的

- Linux x64 或 arm64，glibc 2.28 以上（Debian 10+、Ubuntu 20.04+、RHEL/Rocky 8+ 都行；这是自带 node 的要求）。Navi 自带 node 和它要的 `libatomic`，不用装 node、npm、git 和编译工具。
- 一个指向这台服务器的域名、它的 TLS 证书（下面用 certbot 现取），80 和 443 端口对外（80 给 certbot 取证和续期，443 是 Navi 本身）。
- nginx（已经装着的就用它，不用另装 Caddy 之类）。
- 一个 `sudo` 用户。
- 要给 iPhone 发通知的话（只和 Hub 有关，见第 11 节）：服务器能连出到推送中转的 443 端口；用自己的推送密钥的，是 `api.push.apple.com:443`。

## 2. 下载并校验

从 [Releases](https://github.com/noroot777/navi/releases) 下载同一版的两个文件：`navi-0.4.0-linux-x64.tar.gz` 和 `navi-0.4.0-linux-x64.tar.gz.sha256`（arm64 把 `x64` 换成 `arm64`）。

```
sha256sum -c navi-0.4.0-linux-x64.tar.gz.sha256     # 应当输出 OK
```

## 3. 安装

```
# 专用系统用户和数据目录（数据目录只给 navi 自己读写）
sudo useradd --system --home-dir /var/lib/navi --shell /usr/sbin/nologin navi
sudo install -d -o navi -g navi -m 0700 /var/lib/navi

# 解到 /opt，再用软链 /opt/navi 指向这一版：升级和回滚都只是改这条软链
sudo tar -xzf navi-0.4.0-linux-x64.tar.gz -C /opt
sudo ln -sfn /opt/navi-0.4.0 /opt/navi

# systemd 单元
sudo cp /opt/navi/templates/navi.service /etc/systemd/system/
sudo systemctl daemon-reload
```

包里的东西：

```
/opt/navi-0.4.0/
  bin/navi          命令行入口；数据目录缺省 /var/lib/navi，和 systemd 单元里的一致
  runtime/          自带的 node 和 libatomic
  app/              Navi 本体（server、前端），app/web-builds/ 是预置的前几个版本的前端
  templates/        navi.service、nginx-navi.conf
```

`/opt/navi/bin/navi` 可以再软链到 `/usr/local/bin/navi`，之后直接敲 `navi`。下文照写全路径。

## 4. 首次设置（init）

**先 init，再启动服务。** init 直接写数据库，服务必须停着。

Hub：

```
sudo -u navi /opt/navi/bin/navi hub init --admin 张三 --public-url https://navi.example.com
```

在服务器上干活：

```
sudo -u navi /opt/navi/bin/navi hub init --workplace server --admin zhangsan
```

（这种用法管理员的名字会当目录名，中文名要另加 `--dir-name <英文目录名>`。init 会当场列出缺的东西：agent CLI、git、终端组件，按它说的补，不补也能装好、能登录。）

init 最后打印一条一次性的领取链接 `https://navi.example.com/claim/<token>`。**等第 5、6 步都做完**，管理员在自己电脑的浏览器里打开它，领取个人密钥。之后建账号、停用、解绑本机都在网页上做。

不想等 nginx 配好、或者 nginx 还连不上时，可以经 ssh 隧道在自己电脑上打开同一条链接：

```
ssh -L 14317:127.0.0.1:4317 你的服务器
# 浏览器里把链接的 https://navi.example.com 换成 http://localhost:14317
```

## 5. 启动服务

```
sudo systemctl enable --now navi
sudo systemctl status navi
journalctl -u navi -f                              # 日志
curl -s http://127.0.0.1:4317/api/hub/health       # Hub：{"ok":true,"hub":true,...}
curl -s http://127.0.0.1:4317/api/health           # 两种用法都有：版本、前端指纹
```

服务只听 `127.0.0.1:4317`，公网一律经 nginx。

单元模板按 Hub 用法收紧过（`ProtectSystem=strict`、`ProtectHome=true`、只写 `/var/lib/navi`）。在服务器上干活时 agent 要碰代码目录，按自己放代码的位置放宽 `ReadWritePaths` 等，改 `/etc/systemd/system/navi.service` 后 `daemon-reload` 再重启。

## 6. nginx

模板里的 443 那一段引用 `/etc/letsencrypt/live/<域名>/` 下的证书，证书没有之前 `nginx -t` 过不去（certbot 的 nginx 插件动手前也要先过这一关）。所以分两步：先用一份只有 80 端口的临时配置把证书取下来，再换成完整模板。证书已经有了就跳过第一步，并按实际路径改模板里的 `ssl_certificate*`。

certbot 走 HTTP-01 验证：Let's Encrypt 从公网访问 `http://你的域名/.well-known/acme-challenge/…`，所以 **80 端口必须对外开着**（续期时也要，别取完证书就关），443 是网页和隧道本身。云服务器记得在安全组里也放行这两个端口。

**第一步：取证书**

```
sudo tee /etc/nginx/conf.d/navi.conf >/dev/null <<'NGINX'
server {
    listen 80;
    listen [::]:80;
    server_name 你的域名;
}
NGINX
sudo nginx -t && sudo systemctl reload nginx
sudo certbot certonly --nginx -d 你的域名                  # 取完：/etc/letsencrypt/live/你的域名/ 下有 fullchain.pem、privkey.pem
```

**第二步：换成完整配置**

```
sudo cp /opt/navi/templates/nginx-navi.conf /etc/nginx/conf.d/navi.conf
sudo sed -i 's/navi\.example\.com/你的域名/g' /etc/nginx/conf.d/navi.conf
sudo nginx -t && sudo systemctl reload nginx
curl -sI https://你的域名/                                 # 整条链路：应当是 200
sudo certbot renew --dry-run                              # 续期走得通（certbot 自带的定时器会按时续）
```

模板里的几处不要删：`X-Forwarded-For` / `X-Forwarded-Proto` 要**覆盖**写（Navi 靠它们分辨请求是不是本机直连）；`/_hub/tunnel` 那一段放行 Upgrade（各人本机拨进来的隧道）；SSE 和隧道都是长连接，要关缓冲、拉长超时。nginx 1.25.1 以上把 `listen 443 ssl http2;` 写成 `listen 443 ssl;` 加一行 `http2 on;`。

加用户不用再动 nginx、DNS、证书和防火墙。

## 7. 升级

**在网页上更新**：管理员打开 `https://<域名>/hub`，「我的账号」里的「Hub 程序」有新版本时会有「更新」按钮。Hub 自己下载、验签、重启，页面断开几秒；新版本起不来会自动退回原来的版本和数据，原因写在那张卡上。机制见 [hub.md](hub.md) 10.6。

- 服务器上这一版自己得带着这个功能，所以更早的 Hub 要先照下面手动更新一次。
- 网页更新不动 `/opt`，新版本在 `/var/lib/navi/program/` 里。更新过之后，管理命令只能用 `sudo -u navi` 跑，用 root 直接跑会被拒。
- 之后又照下面在 `/opt` 手动换了版本，以手动装的为准。
- 服务起不来、`journalctl -u navi` 里说「更新记录 … 读不出来 / 写的不对 / 用不了」：多半是 `/var/lib/navi/program` 的属主或权限被改过，`sudo chown -R navi:navi /var/lib/navi/program` 再启动。还不行就停掉服务，照下面在 `/opt` 装上最新版，把那个目录挪开（`sudo mv /var/lib/navi/program /var/lib/navi/program.bad`），再启动。先别删它，`rollback/db` 可能是更新前的数据。

**手动更新**（没有自动更新；不是用 systemd 跑的、自己构建的版本只能这样）。新版本解到旁边，改软链，重启：

```
sha256sum -c navi-0.4.1-linux-x64.tar.gz.sha256
sudo tar -xzf navi-0.4.1-linux-x64.tar.gz -C /opt

sudo systemctl stop navi
sudo cp -a /var/lib/navi /var/lib/navi.before-0.4.1    # 先备份数据目录（停着服务拷，库是一致的）
sudo ln -sfn /opt/navi-0.4.1 /opt/navi
sudo systemctl start navi
curl -s http://127.0.0.1:4317/api/health               # 版本应当是 0.4.1
```

`navi.service` 很少变；升级说明里写了它改过时，再 `sudo cp /opt/navi/templates/navi.service /etc/systemd/system/ && sudo systemctl daemon-reload`。

旧版本的目录先留着，确认新版本没问题后再删：`sudo rm -rf /opt/navi-0.4.0 /var/lib/navi.before-0.4.1`。

**各版本的前端**（只和 Hub 有关）：各人本机的 Navi 是哪一版，Hub 就发哪一版的页面。

- 官方版本 Hub 会自己从 GitHub Release 下载 `navi-web-<版本>.tar.gz` 并验签；新包里还预置了前几个版本的，升级时顺带补上。
- 服务器连不上 GitHub 时，在别处下载好传上去导入：

  ```
  scp navi-web-0.4.1.tar.gz 服务器:/tmp/
  ssh 服务器 'sudo -u navi /opt/navi/bin/navi hub import-web /tmp/navi-web-0.4.1.tar.gz'
  ```

  或者换一个能连上的镜像：`sudo -u navi /opt/navi/bin/navi hub set web-download-base <地址>`。也可以预先拉：`navi hub fetch-web 0.4.1`。
- 管理员自己构建的开发版，在他电脑上的 Navi 里点 设置 → Hub →「上传界面」。
- `navi hub list-web` 列出 Hub 上已有的前端和来源。

## 8. 回滚

（在网页上更新过、想退回 `/opt` 里装着的那一版：停服务，`sudo rm -rf /var/lib/navi/program`，再启动。库不会跟着退，要退就用备份。）

把软链指回旧版本，重启：

```
sudo systemctl stop navi
sudo ln -sfn /opt/navi-0.4.0 /opt/navi
sudo rm -rf /var/lib/navi && sudo cp -a /var/lib/navi.before-0.4.1 /var/lib/navi    # 换回升级前的数据
sudo systemctl start navi
```

数据目录要一起换回去：新版本启动时可能已经升级过库，旧版本不保证认得。代价是升级之后这段时间里在 Hub 上做的改动（新建的账号、绑定、导入的前端）会丢；任务、代码和会话都在各人本机上，不受影响。

## 9. 网页进不去时

这几条直接操作数据库，服务跑着也能用（`init` 除外）：

```
sudo -u navi /opt/navi/bin/navi hub reset-admin          # 给管理员发新的领取链接
sudo -u navi /opt/navi/bin/navi hub invite <名字>         # 给某人发新的邀请链接（旧密钥作废）
sudo -u navi /opt/navi/bin/navi hub users                # 账号与状态
sudo -u navi /opt/navi/bin/navi hub bindings             # 账号 ↔ 本机（编号、机器名、上次在线、指纹）
sudo -u navi /opt/navi/bin/navi hub unbind <账号|机器编号|指纹>  # 解除一台本机的绑定，在线的隧道当场断开
```

一个账号可以绑几台本机。`unbind` 写账号名而他名下不止一台时，会列出每一台的编号，让你照着再执行一次。

## 10. 开预览（可选，只和 Hub 有关）

任务预览跑的是各人电脑上 dev server 的代码，所以不放在主域名下，单独用一个固定的子域名 `preview.<域名>`（原因见 hub.md 第 13 节）。不开这一段，经 Hub 打开时没有预览入口，别的都不受影响。下面几步各做一次，以后加人不再动。

**第一步：DNS**

加一条 `preview.你的域名`，指向同一台服务器（A/AAAA 记录，或 CNAME 到主域名）。等它解析得到再往下：

```
getent hosts preview.你的域名                              # 应当是这台服务器的地址
```

**第二步：证书**

把新名字加进现有那张证书，一张证书两个名字，文件还在原来的目录：

```
sudo certbot certonly --nginx --expand -d 你的域名 -d preview.你的域名
```

**第三步：nginx**

第 6 节的配置末尾已经有预览那一段，每行以 `#preview# ` 注释着，去掉这个前缀就启用：

```
grep -c '^#preview#' /etc/nginx/conf.d/navi.conf           # 是 0 就先看下面「旧配置」
sudo sed -i 's/^#preview# \{0,1\}//' /etc/nginx/conf.d/navi.conf
sudo nginx -t && sudo systemctl reload nginx
```

旧配置（装的时候模板里还没有这一段）：从新版本的模板里取出来接在末尾，再 `nginx -t` 和 reload：

```
sed -n 's/^#preview# \{0,1\}//p' /opt/navi/templates/nginx-navi.conf | sed 's/navi\.example\.com/你的域名/g' | sudo tee -a /etc/nginx/conf.d/navi.conf >/dev/null
```

证书不在 `/etc/letsencrypt/live/你的域名/` 的，把这一段里的 `ssl_certificate*` 改成实际路径。

**第四步：告诉 Navi**

```
sudo -u navi /opt/navi/bin/navi hub set preview-url https://preview.你的域名
```

立刻生效，不用重启。写错时会说清原因：必须是 https、只写到域名、不能和主域名相同。

**确认通了**

```
curl -s https://preview.你的域名/                          # 应当是：这个域名只用来打开任务预览。
```

然后在浏览器里从主域名打开 Navi（已经开着的页面刷新一次），任务的回复框里出现「打开预览」，点开能看到页面；改一处代码，热更新能到。对不上时：

| 看到的 | 多半是 |
|---|---|
| `curl` 报证书名字不符 | 第二步没做，或者 nginx 还没 reload |
| `curl` 回来的是 Navi 的登录页 | 第四步没做，或者写的不是这个域名 |
| `curl` 连不上、回 502 | DNS 没生效，或者 Navi 没起来（`systemctl status navi`） |
| 页面里没有「打开预览」 | 页面没刷新；或者那台电脑上的 Navi 太旧 |
| 打开后说「要升级」 | 那台电脑上的 Navi 不支持经 Hub 预览，升级它 |
| 页面出来了，但改代码不热更新 | nginx 那一段里 `Upgrade` / `Connection` 两行被删了 |

**关掉预览**：`navi hub set preview-url off`，已经打开的预览当场断开。DNS、证书和 nginx 那一段留着无害。

## 11. 手机通知（只和 Hub 有关）

任务完成、失败、等人回复，或者 Bot 说完了的时候，iPhone 上弹系统通知。**不用配置**：在手机的「设置 → 通知」打开就能收到。苹果只让应用发布者的密钥给 Navi 发通知，所以 Hub 把通知加密以后交给发布者的推送中转，由它发给苹果；中转和苹果都看不到内容。

服务器要能连出到中转的 443 端口（走 `HTTPS_PROXY` 也行）。用的是哪个地址、通不通，管理员在 `https://<域名>/hub` →「我的账号」→「手机通知」看得到；同一行能关掉，旁边的菜单里能换地址。没收到时在这里点那部手机的「发测试」，原因就写在那一行。

### 用自己的推送密钥

自己编译 iOS 应用的人，和应用的发布者，才用得上：密钥只对它所在的开发者团队的应用有效，别的团队的配了也发不到官方的 Navi。配好以后直接发给苹果，不经中转。

1. 放行出站：服务器要能直接连出到 `api.push.apple.com:443`；用 Xcode 直接装的开发版还要 `api.sandbox.push.apple.com:443`。不走 `HTTPS_PROXY`。

   ```
   curl -sS --http2 -o /dev/null -w '%{http_code}\n' https://api.push.apple.com/3/device/0     # 有状态码（405 之类）就是通的
   ```

2. 打开 <https://developer.apple.com/account/resources/authkeys/list>，新建一把勾了 Apple Push Notifications service (APNs) 的密钥，环境选 Sandbox & Production，下载 `AuthKey_XXXXXXXXXX.p8`。**只能下载一次。** Team ID 在开发者后台的 Membership details 里。
3. 在「手机通知」那一行的菜单里点「用自己的推送密钥」，选那个文件，填 Team ID，保存。
4. 已经打开通知的手机，打开一次 Navi 就换过来。

密钥存在数据目录里的 `navi.db.apns.json`（只给 `navi` 用户读写），备份数据目录时会一起带上，按密钥保管。机制见 [hub.md](hub.md) 第 17 节。

## 12. 替别的 Hub 转发手机通知（只和应用的发布者有关）

让别人自建的 Hub 不用密钥也能给官方的 Navi 发通知。用的是同一个 Navi 服务，单独占一个固定的子域名 `push.<域名>`，这个域名上只有转发用的那几条接口。先照第 11 节配好密钥，下面几步各做一次。

**第一步：DNS**

加一条 `push.你的域名`，指向同一台服务器：

```
getent hosts push.你的域名                                 # 应当是这台服务器的地址
```

**第二步：证书**

`--expand` 要把这张证书上**已有的名字全部列上**，漏了哪个，哪个就从证书里掉了。先看现在有哪些：

```
sudo certbot certificates                                 # 看 Domains 那一行
sudo certbot certonly --nginx --expand -d 你的域名 -d preview.你的域名 -d push.你的域名      # 没开预览的去掉中间那个
```

**第三步：nginx**

第 6 节的配置末尾有这一段，每行以 `#push# ` 注释着，去掉这个前缀就启用：

```
grep -c '^#push#' /etc/nginx/conf.d/navi.conf              # 是 0 就先看下面「旧配置」
sudo sed -i 's/^#push# \{0,1\}//' /etc/nginx/conf.d/navi.conf
sudo nginx -t && sudo systemctl reload nginx
```

旧配置（装的时候模板里还没有这一段）：从新版本的模板里取出来接在末尾，再 `nginx -t` 和 reload：

```
sed -n 's/^#push# \{0,1\}//p' /opt/navi/templates/nginx-navi.conf | sed 's/navi\.example\.com/你的域名/g' | sudo tee -a /etc/nginx/conf.d/navi.conf >/dev/null
```

证书不在 `/etc/letsencrypt/live/你的域名/` 的，把这一段里的 `ssl_certificate*` 改成实际路径。

**第四步：打开开关**

管理员打开 `https://<域名>/hub` →「我的账号」→「手机通知」，打开「替别的 Hub 转发手机通知」。没配密钥时没有这个开关；公网地址是 IP 的开不了。

**确认通了**

```
curl -s https://push.你的域名/                             # 应当是：这个域名只用来转发手机通知。
curl -s -o /dev/null -w '%{http_code}\n' https://push.你的域名/api/auth/state     # 应当是 404
```

再找一台没配密钥的 Hub，在手机上打开通知，点「发测试」：手机弹出来，这边开关旁的「查看」里多出那台 Hub。对不上时：

| 看到的 | 多半是 |
|---|---|
| `curl` 报证书名字不符 | 第二步没做，或者 nginx 还没 reload |
| `curl` 回来的是 Navi 的登录页 | nginx 那一段里 `Host` 那一行被改了；或者 Navi 还是没有转发功能的旧版本 |
| `curl` 连不上、回 502 | DNS 没生效，或者 Navi 没起来（`systemctl status navi`） |
| 那台 Hub 上写「推送中转现在没有开」 | 第四步没做 |
| 那台 Hub 上写「推送中转的密钥出了问题」 | 苹果不认这把密钥，原因写在这边「苹果推送密钥」那一行 |

「查看」里是最近 7 天每台 Hub 发了多少、没发成的原因，滥用的在那里停用。关掉开关、删掉密钥当场生效，那些 Hub 上会写「推送中转现在没有开」，再打开自己恢复。DNS、证书和 nginx 那一段留着无害。

## 发布签名密钥（只和发布 Navi 的人有关）

Hub 只发带官方签名的前端产物包（`navi-web-<版本>.tar.gz`，hub.md 5.2），在网页上更新自己时也只装带官方签名的 Linux 服务器版（`.tar.gz.sig`，hub.md 10.6）。签它们的是同一把**专门的 ed25519 密钥**，不复用 Sparkle 或 Windows 的签名密钥：这把一丢，拿到它的人能让每台 Hub 把他的代码当成官方前端发给所有浏览器，还能让 Hub 更新成他的程序（要先骗过下载地址）。

- **公钥**编在 `server/src/hub/release-key.ts`（`OFFICIAL_RELEASE_PUBLIC_KEY`），随 Hub 发出去。
- **私钥**只放两处：
  1. 发布流水线的 GitHub Secret `NAVI_WEB_RELEASE_SIGNING_KEY`（PKCS#8 PEM 原文）。`release.yml` 里只有 publish job 的签名发布那一步拿得到它；`desktop/shared/release-together.mjs` 一开始就把它从环境里取走，只交给签前端产物包和 Linux 服务器版那几份，mac、Windows 的发布子进程拿不到；签好的包写进 0600 的临时目录，传完即删。
  2. 一份离线备份（密码管理器，或者开发机上仓库之外的 `~/.config/navi/hub-web-release-signing.pem`，权限 0600）。**绝不进仓库、任务说明、日志。**

**生成**（只在第一次、或者换钥时做）：

```
# 私钥：PKCS#8 PEM，0600，已经有这个文件就拒绝覆盖
node -e 'const { privateKey } = require("node:crypto").generateKeyPairSync("ed25519");
  require("node:fs").writeFileSync(process.env.HOME + "/.config/navi/hub-web-release-signing.pem", privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600, flag: "wx" })'
# 公钥：SPKI DER 的 base64，就是 release-key.ts 里那一行
node -e 'console.log(require("node:crypto").createPublicKey(require("node:fs").readFileSync(process.env.HOME + "/.config/navi/hub-web-release-signing.pem")).export({ type: "spki", format: "der" }).toString("base64"))'
```

（用 OpenSSL 也行：`openssl genpkey -algorithm ed25519`，要 OpenSSL 1.1.1 以上；mac 自带的 LibreSSL 不支持。）

**放进流水线**：

```
gh secret set NAVI_WEB_RELEASE_SIGNING_KEY --repo noroot777/navi < ~/.config/navi/hub-web-release-signing.pem
```

没装 gh：`pbcopy < ~/.config/navi/hub-web-release-signing.pem`，到 GitHub 仓库的 Settings → Secrets and variables → Actions → New repository secret 粘贴，名字同上。

**核对私钥和编进 Hub 的公钥是一对**（只打印公钥）：

```
node --input-type=module -e '
import { readFileSync } from "node:fs";
const { releasePublicKeyOf } = await import("./desktop/shared/web-bundle.mjs");
const { OFFICIAL_RELEASE_PUBLIC_KEY } = await import("./server/src/hub/release-key.ts");
console.log(releasePublicKeyOf(readFileSync(process.env.HOME + "/.config/navi/hub-web-release-signing.pem", "utf8")) === OFFICIAL_RELEASE_PUBLIC_KEY ? "是一对" : "不是一对");'
```

发布时流水线自己也核这一条：私钥对不上 `release-key.ts` 的公钥就停，什么都不传。

**换钥**（私钥泄露、或者怀疑泄露时）：

1. 生成新的一对（上面那两条命令；旧私钥文件先挪走，命令不覆盖）。
2. 改 `server/src/hub/release-key.ts`：`OFFICIAL_RELEASE_PUBLIC_KEY` 换成新公钥，旧公钥挪进 `RETIRED_RELEASE_PUBLIC_KEYS` 的第一行。
3. 更新 Secret，发一版。

第 2 步那份退役清单不让任何 Hub 认旧钥匙，只告诉发布流水线换钥那条线在哪：Linux 服务器版本来预置最近 4 个已发布版本的前端，挑的时候碰到退役钥匙签的那一份就停，它和更早的都不预置（升级后的 Hub 反正不收）。所以换钥后头几版预置得少，第一版只带它自己的那一份，之后每发一版多一份，直到攒满。历史前端要是哪一代钥匙都验不过、或者文件和它的 manifest 对不上，流水线照旧停下：那不是换钥能解释的，得先查清楚。**忘了第 2 步里挪旧公钥**，Linux 构建会在这一关停下，补上再发。

代价要知道：

- 还没升级的 Hub 只认旧公钥，拿不到新版本的官方前端（提示页会给离线导入命令），也不能在网页上更新，只能手动更新；所以要尽快让各 Hub 升级。
- 升级后的 Hub 不再认旧钥匙签的历史版本。还在用这些旧版本的本机，管理员得用 `navi hub import-web --allow-unsigned` 导入，或者让大家升级本机。
- 泄露期间别人签出来的包，在升级到新公钥之前的 Hub 上照样能过：这正是要尽快换钥、尽快升级 Hub 的原因。
