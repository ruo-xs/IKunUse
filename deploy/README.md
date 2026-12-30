# IKunUse 自托管同步服务

一台服务只对应一个已核验的用户和工作区。服务端通过 HTTPS 保存近 7 天的轮次摘要，WSS 转发在线状态和实时用量。两者共用 TCP 8743、固定 IPv4 对应的自签名证书和配对密钥。客户端校验证书和 IP。建议在云防火墙仅允许自己的设备出口地址或私网访问此端口。不要把 SSH 登录信息、OpenAI 登录文件或私钥放进项目。

## 现有服务升级到 2.2.0

先备份原服务数据和部署配置，保留现有挂载目录、证书、配对密钥与部署用户。更新完整代码后，在原项目根目录运行以下命令。已有服务无需重新初始化。

```bash
docker compose -p ikunuse -f deploy/compose.yaml up -d --build
docker compose -p ikunuse -f deploy/compose.yaml ps
```

确认容器运行的镜像为 `ikunuse-hub:2.2.0`，再更新每台电脑的插件并重启悬浮窗。运行 `npm run devices` 可以手动补传近 7 天的已核验记录。首次同步会在原数据库中增加未决运行段表和完整运行区间表。订阅类型、会话标题和账户原文留在客户端。

2.2.0 兼容老客户端，新增的分段等待、结束边界和弱估算回执需要两端升级。已核验的续跑任务可以携带未确认前段的起止时刻。轮末核验失败时，客户端重新确认登录身份后，仅允许用最小边界收窄本设备已上报的同一运行段。服务端不会据此创建用量。回退至旧服务后，未决前段的保护也会暂时失效。

2.1 同步服务在原有周额度协议之外单独确认 5 小时证据。2.0 服务仍可处理周额度，缺少新回执的短额度资料保留在客户端。若需回退，使用备份的旧代码和 Compose 配置重建原服务，保留现有挂载与证书。只在确认需要恢复历史数据时使用数据库备份，避免覆盖升级后的记录。

## 首次部署

在已登录的**本机**项目目录取得账户与工作区的组合摘要。只把输出的 64 位摘要用于初始化。

```powershell
node --no-warnings -e "const {readAccount}=require('./plugins/ikunuse/src/account.cjs');const {ownerKey}=require('./plugins/ikunuse/src/meter.cjs');readAccount().then(a=>{if(a.mismatch||!ownerKey(a))process.exit(1);console.log(ownerKey(a))})"
```

使用带 Docker 和 Compose 的 Linux 主机，在项目根目录操作。以下为首次部署示例，IP 和摘要需要替换。服务数据保存在容器外的专用目录，已有服务请跳过初始化。

```bash
set -eu
useradd --system --user-group --no-create-home --home-dir /var/lib/ikunuse --shell /usr/sbin/nologin ikunuse
install -d -m 700 -o ikunuse -g ikunuse /var/lib/ikunuse
printf 'IKUN_UID=%s\n' "$(id -u ikunuse)" > deploy/.env
docker compose -p ikunuse -f deploy/compose.yaml build
docker compose -p ikunuse -f deploy/compose.yaml run --rm --no-deps hub init '账户组合摘要' '服务器固定IPv4'
docker compose -p ikunuse -f deploy/compose.yaml up -d
docker compose -p ikunuse -f deploy/compose.yaml ps
```

将 `/var/lib/ikunuse/hub/pair.json` 通过私密渠道复制到每台受信设备的项目目录之外。在客户端执行 `npm ci --ignore-scripts`，然后执行 `npm run pair -- "配对文件路径"`。打开悬浮窗或运行 `npm run live`，使用 `npm run devices` 查询已同步轮次。每台设备应使用独立本机数据库。客户端不需要服务器的 SSH 权限。

## 维护

- 更新代码后使用 `docker compose -p ikunuse -f deploy/compose.yaml up -d --build`。保留 `deploy/.env` 和整个 `/var/lib/ikunuse` 目录。容器重启后，已结算记录和七天内的未决时段保留，在线状态由各端重连恢复。
- 查看服务日志可用 `docker logs --tail 30 ikunuse-hub`。停止服务可用 `docker compose -p ikunuse -f deploy/compose.yaml stop`。
- 配对密钥为整组设备共用，持有者可读写该组统计。任一设备丢失、配对文件泄露、服务器固定 IP 变更或证书到期时，先停止服务，妥善隔离旧数据目录，在空目录重新初始化并重新配对所有设备。证书有效期为 365 天。
- 结束实时连接会清除在线状态。客户端执行 `npm run unpair` 可停止该安装的同步，无法撤销其他配对文件。
