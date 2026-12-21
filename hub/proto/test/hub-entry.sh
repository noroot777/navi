#!/bin/sh
# hub 容器:按模板生成 nginx 配置(只换域名和证书路径)、起 nginx、预置一版前端,然后像 systemd 的
# Restart=always 那样守着 Hub 进程 —— 测试里 kill 掉它就是「Hub 重启」。
set -e
sed -e 's/hub\.example\.com/hub.test/g' \
    -e 's#/etc/letsencrypt/live/hub.test/fullchain.pem#/fixtures/hub.crt#' \
    -e 's#/etc/letsencrypt/live/hub.test/privkey.pem#/fixtures/hub.key#' \
    /opt/proto/templates/nginx-navi-hub.conf > /etc/nginx/conf.d/navi-hub.conf
cp /opt/proto/test/nginx-restrictive.conf /etc/nginx/conf.d/
nginx -t 2>&1
nginx
node hub.mjs import-web /fixtures/navi-web-0.3.11.tar.gz
while true; do
  node hub.mjs serve || true
  echo '{"ev":"hub-exited"}'
  sleep 1
done
