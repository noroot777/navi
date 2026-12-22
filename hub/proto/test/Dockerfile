# 原型的 Linux 验证环境:一个镜像三种角色(hub = nginx + Hub;local = 本机连接器;client = 探针)。
# 构建上下文是 hub/:docker build -f hub/proto/test/Dockerfile -t navi-hub-proto hub
FROM node:22-bookworm-slim
# 国内网络下 deb.debian.org 很慢:docker build --build-arg APT_MIRROR=mirrors.ustc.edu.cn
ARG APT_MIRROR=
RUN if [ -n "$APT_MIRROR" ]; then sed -i "s/deb.debian.org/$APT_MIRROR/g" /etc/apt/sources.list.d/debian.sources; fi \
 && apt-get update \
 && apt-get install -y --no-install-recommends nginx openssl curl ca-certificates procps \
 && rm -rf /var/lib/apt/lists/* /etc/nginx/sites-enabled/default
WORKDIR /opt/proto
COPY proto/ /opt/proto/
COPY templates/ /opt/proto/templates/
RUN node test/make-fixtures.mjs /fixtures
