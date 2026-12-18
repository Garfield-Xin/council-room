# 议事厅 · Council Room

**问一次，让几位 AI 各自想。意见不同，就让它们当面聊。最后你拍板。**

One question. Independent first takes. A decision that stays yours.

[下载社区预览版](https://github.com/Garfield-Xin/council-room/releases/tag/v0.3.0-beta.1)　·　[手机接续](docs/phone.md)　·　[让 AI 带我用](ASK-AI.txt)　·　[怎么接入](docs/connections.md)　·　[隐私与安全](SECURITY.md)　·　[测试记录](docs/verification.md)　·　[MIT](LICENSE)

![议事厅的会议界面，左侧切换议题和私聊，中间选成员，右侧记录决定和跟进](docs/meeting.png)

## 一场讨论，几种用法

- **出门接着聊。** 电脑打开一场讨论，用自己的手机扫码配对。路上看进度、插话、叫停，或把决定记下来。
- **少切窗口。** 你说一次，受邀成员各自请求模型，首轮互相看不到答案。没回复的人会标出来。
- **只追有分歧的地方。** 两席意见相反时可以互相回应一轮。主持在场就归纳，你随时能插话、叫停。
- **把不同服务拉到一起。** ChatGPT、Codex、DeepSeek、Gemini、Claude 和兼容接口可以同场。点头像才看来源、项目和桌面对话入口。
- **单独聊，再带回来。** 项目成员各有私聊。选中你想分享的文字带回议题。独立复核有自己的入口。
- **随时切成会议。** 发言还在原处，旁边多出决定和跟进。只有你能记决定，改主意也留得住原文。

## 下载就能开

在[发行页](https://github.com/Garfield-Xin/council-room/releases/tag/v0.3.0-beta.1)选系统对应的 ZIP，完整解压。想让自己的 AI 助手带你上手？直接把包里的 **发给 AI 助手.txt** 拖给它。也可以打开 `START.html` 看简明说明。

| 电脑 | 文件名末尾 | 打开 |
| --- | --- | --- |
| Mac，Apple 芯片 | `darwin-arm64.zip` | `Council Room.app` |
| Mac，Intel 芯片 | `darwin-x64.zip` | `Council Room.app` |
| Windows，x64 | `win-x64.zip` | `Start Council Room.cmd` |
| Linux，x64 | `linux-x64.zip` | `./start.sh` |

应用在自己的电脑上运行，自动打开本机浏览器。Mac 版尚未公证，Windows 启动脚本未签名。如果系统拦截，请保留安全设置，改用下方源码启动方式。Apple 芯片 Mac 已从安装包试跑。Windows x64 已在 Wine 兼容环境验证，原生 Windows、Intel Mac 和 Linux 尚待实机检查。

## 第一次打开

1. 用**自己的账号**点 `Continue with ChatGPT`，或选「用其他服务开始」。登录后也可以从「私聊 → 连接服务」再接几家。
2. 直接点头像私聊，或在「私聊 → 添加 AI 成员」里写好名字和职责，选来源、模型。项目专属成员在「项目」里添加。
3. 输入问题，点「按议题邀请」调整名单。想让不同服务看到彼此的发言，打开相应选项，再确认发送。

**用量由你掌握。** 每位 AI 单独请求，追问和归纳也会消耗用量。ChatGPT 方案有[适用范围](https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations)。API 由你选的服务商另行结算，应用不会在额度用完时替你改走付费接口。

**记录由你保管。** 临时讨论退出就清空。用 ChatGPT 登录可选本机加密保存。Codex 为成员开临时对话，桌面历史需自行关联，链接只负责打开原对话。每个人都在自己的电脑上运行。把下载包转发给朋友，朋友用自己的账号，双方各有自己的记录。

## 电脑开场，手机接着聊

电脑和手机都连接同一个人的 [Tailscale](https://tailscale.com/download) 私网，准备好 MagicDNS 和 HTTPS。电脑打开想接续的讨论，点 **手机接续**，在手机上扫码并输入电脑上的 8 位配对码。出门后可以切到移动网络。保持电脑唤醒、联网，别关闭应用和页面。

每次只开放这一场，最多两小时。可以随时在电脑断开。账号和密钥留在电脑。详见[配对方法与限制](docs/phone.md)。

## 从源码运行

安装 [Node.js](https://nodejs.org/) 24.24.0 或更新的兼容版本，在项目根目录运行以下命令。日常使用无需安装 npm 依赖。

~~~sh
node server.mjs
~~~

没有自动打开浏览器时，先结束刚才的进程，再用 `node server.mjs --manual`。启动链接只用一次，请勿转发。

[接入更多服务与本机模型](docs/connections.md) · [运行测试](docs/verification.md) · [构建便携包](pack/README.md) · [第三方声明](THIRD_PARTY.md)

欢迎在 [Issues](https://github.com/Garfield-Xin/council-room/issues) 说说你在哪一步卡住了。只写系统、版本和操作即可，别贴密钥、授权链接或私人记录。
