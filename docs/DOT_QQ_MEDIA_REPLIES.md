# QQ 收藏表情与生成图回传

中继只发送图片，不生成图片、不挑选表情，也不存放回复提示词。客户端可沿用已有 QQ 事件订阅，刷新远程 MCP 工具列表后即可看到新增工具。

## 收藏表情

list_qq_stickers 调用 NapCat 的 fetch_custom_face，返回机器人账号 QQ 收藏中的不透明 sticker_id。不向客户端返回原始 CDN 地址。get_qq_sticker_preview 返回静态预览；send_qq_sticker 读取选定收藏，并给原消息所在会话发送一个独立的图片气泡。符合尺寸、帧数和大小限制的 GIF 可以保持动画，超出限制时使用静态图。

send_qq_sticker 参数包含 sticker_id、idempotency_key，以及 event_id（群聊或私聊图片事件）或 message_id（管理员纯文本私聊）中的一个。没有任意收件人、群号、文件路径或图片 URL 输入。

## 生成图

1. begin_qq_image_upload 绑定事件，接收 event_id 或 message_id 中的一个。返回 upload_id、upload_url、upload_token、max_bytes 和 expires_at。建议在开始生图前建上传槽，以便原群事件保留期结束后仍可回传。
2. 客户端生成图片并取得本地文件。对 upload_url 做 HTTPS PUT，正文是原始图片字节；Content-Type 为 application/octet-stream，Authorization 为 Bearer 加 upload_token，并传 x-content-sha256（原文件 SHA-256 小写十六进制）。上传需要正确的 Content-Length。单次最多 8 MiB，凭据约十分钟有效，正确上传后不可重用。
3. 收到 HTTP 201 后，用 upload_id 调 send_qq_generated_image，并提供稳定的幂等键。若上传响应不确定，先调 get_qq_image_upload_status。无需在群里贴上传 URL、令牌、文件路径或图像编码。

Worker 不允许未签名的图片上传，转发到 VPS 的固定回环地址。VPS 核对凭据、长度和 SHA-256，使用 Pillow 进行限量解码、转为 JPEG 后暂存；发送尝试后释放已用图片。生成图不会占用原 MCP JSON 请求的 64 KiB 上限。

## 群聊发送额度

| 类型 | 每个群独立计算的普通成员回复上限（滚动 60 秒） |
| --- | --- |
| 文字 | 2 条 |
| 收藏表情 | 3 张 |
| 生成图 | 默认 1 张（QQ_GROUP_GENERATED_IMAGE_LIMIT 可设置） |

三类额度互不占用，每个群也各自记账。管理员触发的回复不计入普通额度；管理员私聊不受群限流。每个事件每种类型最多一次发送尝试，使用原幂等键查询不确定的结果。普通群消息仍按 1% 抽样，真实 @ 不抽样。文字额度用完不会阻止新的符合规则的事件送到客户端。
