# 把 AI 拉进议事厅

选一种熟悉的服务就能开始。想听不同模型的意见，再加第二家。想换手机接着聊，先在电脑连好服务，再按[手机接续指南](phone.md)配对。

## 先选服务

| 你想用的服务 | 从哪里开始 |
| --- | --- |
| ChatGPT | 首页点 **Continue with ChatGPT**，在新标签页授权，回来选模型。 |
| Codex | 先按下方说明装好本机程序。用 ChatGPT 登录，添加成员时选 Codex。 |
| DeepSeek API | 在 [DeepSeek 控制台](https://platform.deepseek.com/api_keys) 创建密钥。 |
| Gemini | 到 [Google AI Studio](https://aistudio.google.com/apikey) 创建密钥，模型需支持[兼容接口](https://ai.google.dev/gemini-api/docs/openai)。 |
| Claude | 到 [Claude Console](https://platform.claude.com/settings/keys) 创建密钥。按账号要求填写工作区 ID。 |
| OpenAI API | 在 [OpenAI 平台](https://platform.openai.com/api-keys) 创建密钥。想发原声，选支持音频的 GPT-6.3 Astra。 |
| 其他平台 | 查看服务商的开发文档，选「自定义接口」。 |

**使用 API 时**，点「用其他服务开始」或「私聊 → 连接服务」，选服务商，填自己的密钥和可用模型名，核对后确认。每家各填一次。配置时只检查格式，发第一条消息才会向它请求回答。退出后需要重新填写密钥。

**费用分开算。** ChatGPT 和这里的 Codex 使用你授权的[方案用量或余额](https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations)。外部 API 按各自的规则结算。即便订阅带有 [OpenAI API 赠额](https://help.openai.com/en/articles/20001626-api-credits-benefit-for-eligible-chatgpt-subscriptions)，也要核实是否已激活、关联的组织和剩余额度。议事厅不会检查赠额或代设账单上限。

## 加人和项目

「私聊 → 添加 AI 成员」里，写名字和职责，选来源与模型。项目专属成员从「项目 → 添加项目」进入，再填项目名与必要背景。添加时不会扫描文件夹或读取桌面历史。

点头像可以单独聊、看来源、改模型。想把几位放在同一场会议，回到议题，点输入框下的「按议题邀请 → 自己选」。群聊和会议共用同一条记录。

首轮各自回答。若想让来宾或不同平台互相回应，打开「让来宾和其他服务也参与讨论」，发送前再核对名单和内容。关闭时，含外部服务的首轮结束就停。一次最多选十位。

## 在哪里找到对话

**ChatGPT** 的发言在议事厅里看。登录给的是本次使用模型的授权，不能借此读取原有聊天。[授权范围](https://developers.openai.com/siwc/token-sharing-open-source/sign-in)

**Codex** 在第一次收到问题时为该成员开临时对话。群聊和私聊各有一条，退出、叫停或更换模型后可能重建。临时对话不在桌面历史里。Mac 会查找官方桌面应用。其他系统可在启动前把 `ROOM_CODEX_CLI` 设为可信的 Codex 原生可执行文件绝对路径，不能填命令名、软链接或启动脚本。[Codex 连接说明](https://developers.openai.com/siwc/token-sharing-open-source/codex-app-server)

**想从名片回到桌面**，先在 Codex 里选项目，点击新建对话，发出首条消息，再复制这条对话的链接。已有对话可以直接复制。回到议事厅，点头像 →「关联桌面对话」，填项目、对话名称和链接。以后点「桌面端原对话」就能跳回去。也可以用自己的 ChatGPT 原对话地址。只接受 Codex 线程链接和 ChatGPT 原对话地址，不收公开分享链接。两边各自保存消息。

## 接入其他商业服务

「连接服务 → 自定义接口」中填名称、HTTPS 基础地址、模型名和专用密钥。服务商给的版本路径要保留，末尾的接口名由应用补上。**请先核对域名，密钥会发给它。**

| 服务商文档中的协议 | 自动补上的路径 | 认证 |
| --- | --- | --- |
| OpenAI Chat Completions | `/chat/completions` | Bearer |
| OpenAI Responses | `/responses` | Bearer |
| Anthropic Messages | `/messages` | x-api-key，可选工作区 ID |

当前支持能以公网 IPv4 访问的 HTTPS 域名、默认端口、非流式文字回复。不接收内网地址、重定向、带密钥的 URL 或私有协议。服务商只提供聊天网页时，无法直接接入。开发者可以从 [接口适配代码](../lib/connectors.mjs) 和 [协议测试](../test/connectors.test.mjs) 继续扩展。

## 可选的本机模型

只在已准备好可信本机模型时使用。先确认本机服务的日志、联网、转发和费用设置。两种框架都不会借用桌面账号。

**Antigravity SDK** 连接本机的流式 Chat Completions。参考 [Google 本机模型指南](https://antigravity.google/docs/sdk/local-models/)，在独立 Python 3.10+ 虚拟环境内安装[固定版本](https://pypi.org/project/google-antigravity/0.1.24/)。

~~~sh
python -m pip install --only-binary=:all: google-antigravity==0.1.24
~~~

在同一个终端设置下面四项，再运行 `node server.mjs`。模型服务须在 `127.0.0.1` 提供免密钥的 `/v1/chat/completions`，以完整 SSE 流和结束标记返回文字。

| 变量 | 填写内容 |
| --- | --- |
| `ROOM_ANTIGRAVITY_ENABLED` | `1` |
| `ROOM_ANTIGRAVITY_VENV` | 虚拟环境根目录的绝对路径 |
| `ROOM_ANTIGRAVITY_MODEL` | 模型服务使用的完整模型名 |
| `ROOM_ANTIGRAVITY_PORT` | 1024 至 65535 之间的端口号 |

**DeepSeek Harness** 使用非流式回复。按[内核安装说明](../adapters/README.md)准备归档，核对摘要并填写变量。选它后，实际回答来自你指定的本机模型。直接使用 DeepSeek 云端时选 DeepSeek API。

## 语音

点麦克风。听写后，文字先放进草稿，你可以改好再发。[浏览器可能联网识别](https://developer.mozilla.org/en-US/docs/Web/API/SpeechRecognition)。浏览器没有听写时，可以用系统输入法。

发原声时，先给能听的成员配置 [OpenAI API 音频模型](https://developers.openai.com/api/docs/guides/audio-understanding) GPT-6.3 Astra。选接收人，按住说话，松开试听，上滑取消。确认后单独计费。最长 120 秒、最大 4 MiB。原声只发给你选的成员，不自动改成文字。删除会移除本机保存的录音，已送达的请求无法撤回。

[返回首页](../README.md)
