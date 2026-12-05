# QQ 通过 MCP 接入 Dot

本目录归档一次单账号 QQ 私聊及指定群中继部署。已有 QQBot 仍可以按 [原部署说明](DEPLOYMENT.md) 独立运行。本方案复用 NapCat 的 OneBot 通道，在 VPS 上运行单独的 MCP 中继，不要求 Dot 云电脑安装软件。

```text
QQ ⇄ NapCat ⇄ OneBot HTTP / WS ⇄ VPS QQ MCP 中继
                                   ⇅ 私有 Cloudflare Tunnel / VPC Service
                            Worker HTTPS / MCP ⇄ Dot
```

Cloudflare Access 的 SaaS OIDC 应用负责验证邮箱；Worker 只允许配置的邮箱，并给转发请求签发 30 秒断言。VPS 核验同一邮箱、签名、签发者、接收方和有效期。NapCat 的管理页和两个 OneBot 端口都只映射到 VPS 回环地址。中继只接收指定本人 QQ 发来的好友私聊纯文本，使用 SQLite 保存消息和投递状态。同一回复的幂等键不能换键重试；OneBot 接受请求也不代表手机一定已收到。

## 安装包和记录

- [安装包来源和 SHA-256](../deploy/dot-qq/INSTALLERS.md)
- [部署、排障与验收记录](DOT_QQ_OPERATIONS_LOG.md)
- [中继源码、Worker 源码与 systemd 示例](../deploy/dot-qq/)

## VPS 复建

1. 使用 Ubuntu 24.04 LTS（amd64），安装 Docker、Node.js 24、cloudflared 和 python3-pil，按安装包清单校验后再导入 NapCat。原部署令 NapCat 的容器端口 `6099` 映射到宿主机 `127.0.0.1:3080`，`3000`、`3001` 映射到宿主机同号回环端口。持久化容器的 `/app/.config/QQ` 和 `/app/napcat/config`。仅通过 SSH 转发访问 WebUI，由账号本人完成扫码和手机确认。若重启后未自动上线，先查登录状态，再重新扫码。
2. 在 NapCat 的 OneBot 网络配置启用 HTTP（容器内 `0.0.0.0:3000`）与 WebSocket 服务端（容器内 `0.0.0.0:3001`），为两者设同一个随机令牌，消息格式选数组，并关闭上报自身消息。保留宿主机的回环端口映射。测试带令牌的 HTTP `get_login_info` 和 WebSocket 是否可连。
3. 将归档的 `relay.mjs`、`qq-chat.mjs`、`qq-images.mjs` 和 `qq-media-replies.mjs` 放到 VPS 的 `/opt/qq-mcp-relay/`。按安装包清单检出固定版本的参考仓库；在其 `wechat-core-offline/` 下用 Node.js 24 执行 `npm ci --ignore-scripts`。将 `/opt/qq-mcp-relay/reference` 与 `/opt/qq-mcp-relay/node_modules` 分别指向参考仓库的 `wechat-core-offline` 目录和该目录的 `node_modules`。中继使用其中的 Webhook 签名、回调校验与网络地址限制代码，不运行微信服务。
4. 创建独立服务用户 `qq-mcp`，并给它权限写 `/var/lib/qq-mcp`（0700）。参照 [relay.env.example](../deploy/dot-qq/relay.env.example) 在 VPS 创建权限为 0600 的 `/etc/qq-mcp/relay.env`，只填本人 QQ、机器人 QQ、OneBot 令牌、允许的邮箱、Worker 主机名和随机签名密钥。使用 [systemd 示例](../deploy/dot-qq/systemd/) 启用中继；路径不一致时先调整 `ExecStart`。检查本机 `GET http://127.0.0.1:4181/healthz`：OneBot 连接成功会报告 `onebot_ws_connected: true`。

## Cloudflare 和 Dot

1. 在 Workers VPC 创建远程托管 Tunnel，用 systemd 读取权限为 0600 的独立令牌文件，配置 QUIC。创建 VPC Service，目标为 `127.0.0.1`、HTTP 端口 `4181`，选择该 Tunnel 为 DNS 解析器。无需添加公开的 VPS 端口。
2. 部署 `worker/` 下的 Worker。执行 `npm ci`，创建独立 OAuth KV namespace，替换 `wrangler.jsonc` 中的 Worker 主机、KV ID 和 VPC Service ID，再执行 `npm run build` 做 dry-run。启用 `workers.dev`，即可在没有自有域名时提供 HTTPS。
3. 在 Cloudflare Zero Trust 创建 **SaaS application → OIDC**，回调为 `https://<worker-host>/callback`，Allow 策略只包含本人邮箱。将发现文档的 `issuer`、`authorization_endpoint`、`token_endpoint`、`jwks_uri` 分别写入 Worker 的 `ACCESS_ISSUER`、`ACCESS_AUTHORIZATION_URL`、`ACCESS_TOKEN_URL`、`ACCESS_JWKS_URL`，并设置 `ACCESS_CLIENT_ID` 和 `ACCESS_CLIENT_SECRET`。另设 `QQ_OWNER_EMAIL`、独立随机的 `COOKIE_ENCRYPTION_KEY` 和与 VPS 一致的 `QQ_WORKER_SIGNING_KEY`（32 个随机字节转十六进制）；实际值只写到 Cloudflare 和 VPS 的私有配置。公开 `/mcp` 未登录时应返回 `401` 和 OAuth 元数据；缺少必要配置时应返回 `503`。不要把 SaaS 应用创建成 SAML。
4. 在目标 Dot 聊天添加远程 MCP：`https://<worker-host>/mcp`；让账号本人完成 OAuth。确认能列出 `list_recent_qq_messages` 和 `send_qq_reply`，再用 Dot 的事件功能订阅 `qq.owner_text`。Dot 云电脑不需要安装 QQ、Docker、Node.js 或 cloudflared。
5. 用本人 QQ 给机器人发一条测试私聊。Dot 收到事件后，用事件中的真实 `data.message_id` 调用 `send_qq_reply`；同一条回复沿用同一个幂等键，例如 `qq-reply-v1-` 加该事件的 `eventId`。在手机上确认回复确实收到。手动读历史不能代替事件订阅验收。

本人私聊图片和指定群的配置见 [Dot 识图与群聊](DOT_QQ_GROUP_VISION.md)。群聊仅在明确启用的群内工作；真实图片与 QQ 往返应由部署者验证。收藏表情与生成图回传见 [QQ 图片回复](DOT_QQ_MEDIA_REPLIES.md)。暂不支持普通文件附件、Dot 主动同步问答或旧 QQBot 的模型功能。VPS 原配置和登录数据是私有运行状态，不属于复建源码。
