# Dot QQ 中继操作记录

部署会话日期：2026 年 12 月 5 日（北京时间）。这是从操作过程和实测结果整理的日志，不是包含登录信息的原始终端记录。

| 阶段 | 操作和结果 |
| --- | --- |
| 确认部署位置 | Dot 云电脑访问普通 HTTPS 与桌面 QQ 能否联网是两件事。Windows 端通过已知主机指纹和 SSH 密钥接入独立 Ubuntu VPS，在 VPS 安装 Docker；Dot 只连接远程 MCP。 |
| 对照参考仓库 | 查阅 `wechat-mcp-bridge`，安装 Node.js 24.23.0、qrencode、Pillow 等参考依赖，并按固定提交安装锁定的 Node 依赖。微信中继没有启动，也没有绑定微信账号；实际交付改为 QQ。 |
| 试用 QQ 连接器 | 原 NapCat 上游发布和曾用镜像拉取失败。旧 LLOneBot 的 WebUI 能打开，但 QQ 进程反复重启，没有生成二维码；容器没有 OOM 记录。新版 LuckyLilliaBot 能启动 WebUI，但需要项目自己的授权。期间多次输错触发 WebUI 锁定，正确凭据也被拒绝，重启管理进程后验证恢复。 |
| 切回 NapCat | 从第三方备份下载原镜像系列的 Linux 归档，校验 SHA-256 后导入 `mlikiowa/napcat-docker:v4.18.42`。NapCat 连接 QQ 网络并写出二维码；绑定 `/app/.config/QQ` 持久卷。删除两套试用 LLOneBot 容器和镜像及测试容器，未删除运行数据目录或已用数据卷。 |
| 接通 OneBot | 通过 NapCat 受认证的本机管理接口验证 QQ 曾上线，并热加载有独立令牌的 OneBot HTTP / WebSocket。以 `get_login_info` 核对机器人账号；中继健康状态报告 OneBot WS 已连接。 |
| SSH 中断与恢复 | 一度能建立端口 22 的 TCP 连接，但服务器在 SSH 密钥交换之前关闭连接。用户指出访问路径间切换了 VPN，并重启了 VPS；随后 SSH 恢复。首次检查时 NapCat 未自动登录，尝试已记住的账号快捷登录未成功；后续健康检查已重新观察到 OneBot WS 连通。没有把握手断开归因于密码错误。 |
| 配置域名与 Tunnel | 无自有域名，采用 Cloudflare 的 `workers.dev`。安装并校验 cloudflared 2026.12.0，用独立 systemd 用户和凭据文件运行 QUIC Tunnel，配置开机自启，ready 探针实测返回 200。VPC Service 核对指向 VPS 私有回环端口 4181。 |
| 配置 Worker | 以固定提交的 Cloudflare OAuth 模板改造为转发 Worker，创建独立 OAuth KV 并绑定 VPC Service。CLI OAuth 能部署 Worker，Access 应用 API 返回 403，改由账号本人在控制台建立 SaaS OIDC 应用；最初误建的 SAML 配置没有用于部署。Worker 缺少认证参数时实测返回 503。 |
| 配置并验证访问控制 | 用公开 OIDC discovery 核对端点，配置唯一邮箱、Worker 签名密钥与 Access OIDC 参数；实际凭据只保存在部署环境。本机测试验证签名转发及错误邮箱拦截，VPS 测试验证正确签名能列出工具、缺少签名或使用错误邮箱／过期签名返回 403。补齐 Access 设置后，公网 MCP 未认证请求实测返回 401，OAuth 资源元数据返回 200。 |
| 当前验收边界 | 已验证 NapCat、OneBot、中继和 Tunnel 服务活跃，以及公网 OAuth 入口。还没有观察到 Dot 用户登录之后的真实工具调用、`qq.owner_text` 订阅和手机 QQ 实际收到回复的完整往返，不把它记作通过。 |

原始日志、聊天正文、QQ 登录缓存、令牌、密码、实际账号及机器标识不放进 Git。本记录不包含凭据变化的具体值。

### 网页“未能确认连接状态”排查

网页端 OAuth 回调和令牌交换成功，后续 MCP POST 返回 502。VPS 与 Tunnel 本身在线，Worker 通过 VPC 请求 VPS 本机健康接口返回 200。问题发生在 Worker 构造转发请求时使用了不兼容的重定向模式。改为手动处理重定向、拒绝源站 3xx，并对转发请求体实施 64 KiB 上限；同时补上根路径 OAuth 资源发现与不支持的流式 GET 响应。生产探针实测 MCP 初始化、工具列表和事件列表均返回 200，验证后移除探针。实际 Dot 页面重新关联及 QQ 消息往返仍需验收。

### 增加图片和指定群聊

保留原私聊文字订阅，新增私聊图片和指定群事件。正向 OneBot HTTP、WebSocket 及 Tunnel 无需更换。图片按事件取回受限 QQ CDN 的原图，校验后以 MCP image 内容返回。群上下文按群分开；普通消息用 1% 抽样，真实 @ 不抽样；实际发送时强制检查所有指定群共用的滚动限额，管理员不占普通额度。

通过五项群聊规则测试、合成图的 Pillow 解码及 JPEG 转换测试。正式 VPS 已配置一个获准群，原订阅未丢失；用经过签名的只读 MCP 调用确认了新旧事件和工具。检查时机器人尚未成为获准群的成员，两个新事件尚未在 Dot 订阅。未发送测试 QQ 消息，也未把真实 QQ 图片在 Dot 中的识别或群聊往返记作通过。

### 设置群友口吻

中继 0.2.1 将自然群聊指令放进群上下文工具的 reply_guidance，也增加只读查询工具。上线前测试仍通过，线上验证了 MCP 初始化和提示词查询，1% 普通消息抽样和每分钟两条的服务端限制未改。Dot 的私聊图片和群聊订阅均已生效；口吻变化还需真实群聊验证。
