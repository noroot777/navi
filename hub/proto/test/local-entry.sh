#!/bin/sh
# local 容器:第一次起来时用绑定码绑定(身份存在 /data 卷里,换版本重建容器也还是同一台机器)。
set -e
if [ ! -f /data/bound ]; then
  node local.mjs bind "$BIND_CODE"
  touch /data/bound
fi
exec node local.mjs run
