# 安装包清单

以下按本次使用的版本记录。Linux 安装包放在仓库的本地 **data/dot-qq-installers/**，该目录由 Git 忽略。NapCat 镜像归档约 612 MB，不放进 Git；在另一台机器复建时可从下表重新获取。供应链校验值用于核对内容，并不表示第三方存档获得了原作者的重新签名。

| 安装包 | 来源 | SHA-256 |
| --- | --- | --- |
| napcat-v4.18.42-amd64.tar | [NapCatQQ 第三方发布备份（Linux amd64）](https://github.com/XingYunStar/NapCatQQ/releases/download/v4.18.42/napcat-docker-v4.18.42-amd64.tar) | 85e3fd02b58fd836a0177734b6ff77a896000bcfcf209b3b200d7e8b8452df7c |
| node-v24.23.0-linux-x64.tar.xz | [Node.js 24.23.0 官方发行包](https://nodejs.org/dist/v24.23.0/node-v24.23.0-linux-x64.tar.xz) | 2fc22187ff0f84142061112bb34fa8e1f5161172f0735b8aa98ba45917fa2369 |
| cloudflared-2026.12.0-linux-amd64.deb | [Cloudflare 官方 release](https://github.com/cloudflare/cloudflared/releases/download/2026.12.0/cloudflared-linux-amd64.deb) | 463f9762f77350d19cccfa2e8a518f7d69465af9532ef68427c6d1f740c5417d |

Linux 可以在安装包目录执行 **sha256sum -c SHA256SUMS**。Docker 导入 NapCat 后的标签为 **mlikiowa/napcat-docker:v4.18.42**，本次导入后 Docker 报告的镜像 ID 为 **sha256:696e9574a0f6fb2f86cbecba8a32048f2a5823117dc9b13c6c02637ad890fa8b**。镜像 ID 和整个 TAR 文件的 SHA-256 是两种不同的校验值。

用于中继 Webhook 的参考源码：[wechat-mcp-bridge 固定提交](https://github.com/zxshm/wechat-mcp-bridge/tree/3ae715e92ef9c47652e42f48459efca74c83ae06)。Worker 的 Access OAuth 处理器来自 [Cloudflare 模板固定提交](https://github.com/cloudflare/ai/tree/34a8f4c00c0871883215a7114e9a7f3e7747ee1b/demos/remote-mcp-cf-access)，已做邮箱和令牌校验适配；附原始 MIT 许可证。Worker npm 版本锁定在 **worker/package-lock.json**。

## 旧安装包与已停用镜像

- **data/napcat/NapCat.Shell.v4.18.38.zip**：此前 Windows 测试用，SHA-256 为 **735f2e633247df3ffd6e8ee8b84d7039c315b2655f5807e5f0029f93d2c30016**。
- **data/napcat-portable/NapCat.Shell.Windows.OneKey.zip**：此前 Windows 一键包，SHA-256 为 **46c3ec155aa61f12e89bbf97013a21243d00b0019b5565992a88852d7627f39c**。上述两个文件原已在本地忽略目录，保持原位。
- **initialencounter/llonebot:latest**：首轮试用，拉取时 digest **sha256:15675b94c5bfd3b6452cb56bad4872de36a1d7c5f105534cfefe8ff1a5c17f92**。QQ 进程反复退出，后从 VPS 删除。
- **linyuchen/llbot:9.0.11**：第二轮试用，拉取时 digest **sha256:395c1802806fcbfb7c7b272d570f4903b97d7f2c0a6bd2a717b968e3d8761b57**。该版本需另走授权流程，切回 NapCat 后从 VPS 删除。两套已停用镜像只保留历史记录，不作为本方案安装包下载或恢复。
