# Web 鉴权与速率限制探针原始摘要（2026-12-25）

目标：`qwenpaw` 上 `gemini-wechat` 的 3721 控制面，经 `nanoneuro` Nginx 的公网入口 `https://hakimi.laobanzhang.de5.net:8443` 及容器回环 `127.0.0.1:3721`。
以下均为只读或合成错误密码请求；未登录、未修改密码、未读取/打印任何密钥原文。

## 1. 公网入口正常请求与伪造代理头请求

从跳板机对公网 IPv6 入口执行 `/api/auth/status`：

```json
// 正常请求
{"ok":true,"enabled":true,"isLocal":false,"bypassedByLocal":false,"authenticated":false,"passwordSet":true,"passkeyCount":0,"requirePasskey2FA":false,"tokenTtlSeconds":10800,"clientIp":"2404:3881:100:1000::6440:110"}
// 同时伪造 CF-Connecting-IP / X-Forwarded-For / X-Real-IP 为 127.0.0.1
{"ok":true,"enabled":true,"isLocal":false,"bypassedByLocal":false,"authenticated":false,"passwordSet":true,"passkeyCount":0,"requirePasskey2FA":false,"tokenTtlSeconds":10800,"clientIp":"127.0.0.1"}
```

结论：公网入口的本地免密未直接被这三个请求头绕过；Nginx 覆盖了 `X-Real-IP` 为真实地址。但 spoof 请求的 `clientIp` 显示 `CF-Connecting-IP` 被应用程序优先采用，直接控制登录限速桶。

Nginx 相关配置（跳板机只读摘录）：`server_name hakimi.laobanzhang.de5.net;`，`proxy_set_header Host $http_host;`、`proxy_set_header X-Real-IP $remote_addr;`、`proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;`；未覆盖或清除 `CF-Connecting-IP`。

## 2. 公网登录限速桶绕过（只使用合成错误密码）

对 `POST /api/auth/login` 连续发送合成错误密码，并指定合成测试网段 IP：

```text
CF-Connecting-IP=198.51.100.10 -> {"ok":false,"error":"密码错误"} HTTP=401
CF-Connecting-IP=198.51.100.10 -> {"ok":false,"error":"密码错误"} HTTP=401
CF-Connecting-IP=198.51.100.10 -> {"ok":false,"error":"密码错误"} HTTP=401
CF-Connecting-IP=198.51.100.10 -> {"ok":false,"error":"密码错误"} HTTP=401
CF-Connecting-IP=198.51.100.10 -> {"ok":false,"error":"密码错误"} HTTP=401
CF-Connecting-IP=198.51.100.10 -> {"ok":false,"error":"密码错误次数过多，请 300 秒后再试"} HTTP=401
CF-Connecting-IP=198.51.100.11 -> {"ok":false,"error":"密码错误"} HTTP=401
```

结论：第 6 次能锁定第 1–5 次使用的桶，证明限速键由客户端可控制的 `CF-Connecting-IP` 决定；更换该请求头即恢复猜测，没有按账户的全局限速。`passkeyCount=0`，因此配置 `requirePasskey2FA=true` 在远程登录时未生效，仅密码单因子。

## 3. 容器回环与 Host/Origin 校验

在 `qwenpaw` 容器内执行：

```text
curl -H 'Host: evil.example' -H 'Origin: https://evil.example' http://127.0.0.1:3721/api/auth/status
{"ok":true,"enabled":true,"isLocal":true,"bypassedByLocal":true,"authenticated":true,"passwordSet":true,"passkeyCount":0,"requirePasskey2FA":false,"tokenTtlSeconds":10800,"expiresAt":null,"clientIp":"127.0.0.1","passkeys":[]}
```

同 Host/Origin 读取 `/api/snapshot`（只输出布尔与长度，不输出密钥值）：

```json
{"status":200,"ok":"yes","decisionApiKeyPresent":true,"decisionApiKeyLength":53,"aiStudioApiKeyPresent":true,"aiStudioApiKeyLength":53,"watchChats":2,"personaPresent":true,"logsReturned":11}
```

结论：服务端不校验 `Host`/`Origin`，对任意 Host 的回环请求直接授予管理员权限；`/api/snapshot` 与 `/api/settings` 将真实 API Key 原文交给客户端。该问题影响使用 `host=127.0.0.1` 与 `bypassLocal=true` 的本地/回环部署（DNS Rebinding 风险），不等于公网入口无需密码。

## 4. 线上有效安全配置与文件权限

```json
{"agy":{"sandbox":true,"disableTerminal":true,"disableSlashCommands":true,"allowedMcpTools":[],"deniedMcpTools":[],"hotMount":true,"sandboxDir":".agy-sandbox"},"webUi":{"host":"127.0.0.1","port":3721,"auth":{"enabled":true,"bypassLocal":true,"trustProxy":true,"tokenTtlSeconds":10800,"requirePasskey2FA":true}},"memory":{"enabled":true,"autoExtractProvider":"agy_only","maxEntriesPerChat":100,"maxGlobalEntries":100},"dshFallbackEnabled":false,"aiStudioEnabled":false}
```

```text
666 root:root 4575 settings.json
666 root:root  298 data/auth.json
666 root:root 4384 prompts/persona.md
50 files under shared .agy-sandbox/ (media cache inventory; contents not read during audit)
```

`data/auth.json`：`{"passwordSet":true,"passkeys":0,"sessionSecretLength":64}`。

运行身份复核：`supervisorctl status gemini-wechat` 显示 pid 4112；`ps -o pid=,user=,comm= -p 4112` 输出 `4112 root node`。
