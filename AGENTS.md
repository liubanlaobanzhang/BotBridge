# 项目开发与验收规范

- 完成代码或前端页面修改后，验收只需要执行 `npm run build` 确认编译构建通过即可。
- 不要在浏览器中进行检验（不要启动浏览器子智能体、不要打开网页预览或做浏览器端到端检查），除非用户在当次对话中明确要求浏览器检验。
- 在对某个文件进行修改之前，先确认远程服务器和本地的版本/修改时间，对最新的版本进行更新。


# 远程服务器 (`ssh: qwenpaw`) 与同步部署指南

> 安全约定：本文档不记录任何明文密码、API Key、SS 密钥或订阅 Token，敏感配置均引用服务器本地/NAS 配置文件路径。

## 1. SSH 连接与跳板拓扑

- 本地 SSH 配置：`~/.ssh/config`（Windows：`C:\Users\laobanzhang\.ssh\config`）
  - 跳板机 `NanoNeuro` / `nanoneuro`：`nanoneuro.cc.cd:22`，`AddressFamily inet6`（纯 IPv6 连接）
  - 目标机 `qwenpaw`：`ProxyJump NanoNeuro`，连接反向隧道 `127.0.0.1:2222`
- **Windows PowerShell 注意事项**：
  - 管道发送 Bash 脚本到 SSH 时必须剔除 CRLF：`| ssh qwenpaw "tr -d '\r' | bash -s"`
  - 不要并发发起多个 SSH/SCP 连接（易触发跳板 `Connection reset by peer`），请**串行执行**。
  - 禁止在 `bash -c` 中使用会匹配到自身命令行的 `pkill -f`。

## 2. NAS 持久化目录与容器路径

`qwenpaw` 是临时 Pod（Debian 12 x86_64，PID 1 为 `supervisord`），重启后容器镜像层会还原，sshd 与 `/root` 会丢失，关键文件均持久化在 NAS：

```bash
NAS=/run/csi/mount-root/nas/4079184d856ecc166ed19d4887083405/workspaces/default
# （容器内软链：/app/working/workspaces/default -> $NAS）
```

| 路径 | 用途 |
| --- | --- |
| `$NAS/gemini-wechat/` | 猫窝项目本体（`src/`, `dist/`, `public/`, `prompts/`, `settings.json`, `data/`） |
| `$NAS/persist/bin/` | `agy` 代理包装脚本与 `agy.real`（Linux 环境变量代理注入） |
| `$NAS/persist/gemini/` | `agy` 登录态与配置持久化 |
| `$NAS/persist/mihomo/` | `mihomo` 配置及 Cloudflare WARP IPv6 账号（`warp-account.json`） |
| `$NAS/persist/wx-data/backup/` | `wx-backup.sh` 每 5 分钟在线备份的微信数据（含 SQLCipher 加密 `.db`） |
| `$NAS/persist/wx-backup.sh` | 微信数据定时备份脚本 |
| `$NAS/qwenpaw-ssh-up.sh` | Pod 重启后一键恢复 `sshd`、反向隧道（`2222`/`13721`）并调用 `qwenpaw-restore.sh` |
| `$NAS/qwenpaw-restore.sh` | 恢复全局代理、`mihomo`、`hk-tunnel`、`wx-serve`、`wx-backup`、`gemini-wechat` 等 |
| `$NAS/id_tunnel` | `qwenpaw` 到跳板机的 SSH 隧道私钥 |

容器本地运行路径（重启会重建，由恢复脚本拉起）：

- `/var/lib/wx-data`（`chmod 700`）：`wx-serve` 实际数据目录（避免 NFSv3 `nolock` 导致 SQLite WAL 报错 `500 operation_failed`）
- `/var/lib/wx-data/api-token`：`AGENT_WECHAT_TOKEN_FILE`
- `/etc/supervisor/conf.d/supervisord.conf`：`supervisord` 主配置（不自动 include 其他 `.conf`）
- `/var/log/*.log`：各服务日志
- 全局代理配置：`/etc/profile.d/99-proxy.sh`, `/root/.bashrc`, `/etc/environment`, `/etc/apt/apt.conf.d/99proxy`, `/etc/chromium.d/99-proxy`

## 3. `supervisord` 服务与代理端口

- `supervisord` 管理服务：`app`（**平台主服务，禁止重启**）、`dbus`、`xvfb`、`xfce4`、`mihomo`、`hk-tunnel`、`wx-serve`、`wx-backup`、`gemini-wechat`
- `mihomo`（`mode: global`, `ipv6: true`, `external-controller: 127.0.0.1:9090`）端口规划：
  - `127.0.0.1:7890`：美国 LAX 落地（`agy`、`gemini-wechat`、`decision`/`aiStudio` 代理及默认 Shell）
  - `127.0.0.1:7891`：香港节点（经 `hk-tunnel` `127.0.0.1:17891` SSH SOCKS5 转发，专供 `wx-serve`）
  - `127.0.0.1:7892`：Cloudflare WARP 用户态 WireGuard IPv6 出口（容器无 `/dev/net/tun` 和 `CAP_NET_ADMIN`）
- `NO_PROXY`：`localhost,127.0.0.1,::1,127.0.1.1,127.0.1.2,127.0.1.3,154.49.152.13`
- Web 面板：`https://hakimi.laobanzhang.de5.net:8443` 与 `:8444`（经 `nanoneuro` Nginx SNI → `127.0.0.1:18446` → 隧道 `127.0.0.1:13721` → 容器 `3721`；证书在 `nanoneuro:/root/cert/hakimi.laobanzhang.de5.net/`）

## 4. 常用同步、部署与重启命令

### 4.1 同步改动文件并构建重启（示例）

```powershell
# 1. 本地编译检查
npm run build

# 2. 打包改动文件（注意不要覆盖服务器 settings.json 与 data/）
tar -czf patch.tar.gz src/decisionClient.ts src/memoryWorker.ts src/chatWorker.ts public/index.html
scp patch.tar.gz qwenpaw:/tmp/patch.tar.gz
Remove-Item patch.tar.gz

# 3. 远端解压、编译并重启 gemini-wechat（串行执行）
@'
set -e
NAS=/run/csi/mount-root/nas/4079184d856ecc166ed19d4887083405/workspaces/default
cd "$NAS/gemini-wechat"
tar -xzf /tmp/patch.tar.gz
rm -f /tmp/patch.tar.gz
npm run build
supervisorctl -c /etc/supervisor/conf.d/supervisord.conf restart gemini-wechat
sleep 15
supervisorctl -c /etc/supervisor/conf.d/supervisord.conf status gemini-wechat
curl -sf http://127.0.0.1:3721/api/auth/status
'@ | ssh qwenpaw "tr -d '\r' | bash -s"
```

### 4.2 Pod 重启后恢复

在容器内终端直接执行：

```bash
bash /run/csi/mount-root/nas/4079184d856ecc166ed19d4887083405/workspaces/default/qwenpaw-ssh-up.sh
```

### 4.3 常见排查

- 检查微信服务：`supervisorctl -c /etc/supervisor/conf.d/supervisord.conf status wx-serve wx-backup gemini-wechat`
- `wx watch` 游标异常（`Event connection unavailable`）：检查 `$NAS/gemini-wechat/data/wx-cursor.txt` 是否领先当前容器游标，必要时删除后重启 `gemini-wechat`。
- 切换 `qwenpaw` 运行状态时，切勿重启 `[program:app]`。

