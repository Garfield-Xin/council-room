# 连接外部模型

## DeepSeek 或 OpenAI API

在应用内选择服务，填入自己的 API 密钥，核对模型，再确认接收方和用量。社区版网页和主程序只使用你在界面手动填写的云端密钥，不读取环境变量中的云端密钥。密钥仅在本次会话的内存中保留，退出或换号时清除。配置成功只表示格式可用，发送前不会试调服务。

- [DeepSeek 接入](https://api-docs.deepseek.com/)默认使用 deepseek-flash。[按输入和输出计费](https://api-docs.deepseek.com/quick_start/pricing/)。
- [OpenAI Responses API](https://developers.openai.com/api/docs/guides/text) 默认使用 gpt-6.3-astra。[API 单独计费](https://developers.openai.com/api/docs/pricing)。如有[订阅附带的 API 赠额](https://help.openai.com/en/articles/20001626-api-credits-benefit-for-eligible-chatgpt-subscriptions)，请先核实是否已激活，并检查关联组织的余额。

只有开发者脱离应用单独调用内部模块 ExternalProviders 时，才可用 ROOM_ENABLE_API=1 启用专用的 ROOM_DEEPSEEK_KEY 或 ROOM_OPENAI_KEY，并通过 ROOM_DEEPSEEK_MODEL 或 ROOM_OPENAI_MODEL 选择模型。请勿把密钥写入仓库、教程或发布包。

## DeepSeek Harness 本机内核

这是可选的[官方 Harness](https://github.com/deepseek-ai/deepseek-harness) 文本内核，需自行准备本机模型。先确认模型服务只在本机工作，不转发请求。它需要在 127.0.0.1 提供兼容的 POST /v1/chat/completions，使用准确的模型名，接受 system、user 两条消息，无需认证。

使用 Node.js 26 和 npm，在源码根目录依次运行以下命令。请使用新的独立目录。第二条命令会下载锁定的依赖，关闭安装脚本和额外插件解析。

~~~sh
node adapters/prepare-harness.mjs manifest ../room-core
npm ci --prefix ../room-core --legacy-peer-deps --no-bin-links --ignore-scripts --no-audit --no-fund
node adapters/prepare-harness.mjs pack ../room-core
~~~

构建成功会输出 SHA-256。在启动议事厅的进程中设置以下变量。

| 变量 | 填写内容 |
| --- | --- |
| ROOM_HARNESS_ENABLED | 1 |
| ROOM_HARNESS_ARCHIVE | 生成的 local.dsh.json 的绝对路径 |
| ROOM_HARNESS_SHA256 | 上一步输出的 64 位摘要 |
| ROOM_HARNESS_MODEL | 本机模型服务使用的完整模型名 |
| ROOM_HARNESS_LOCAL_PORT | 该服务的端口号，范围 1024 到 65535 |

重启应用，在来源中选择 DeepSeek Harness。每次发言启用一个临时内核进程，禁用工具和内核直接联网，由应用向指定本机端口请求一次。仅使用可信来源的依赖和模型。[Node 权限控制](https://nodejs.org/api/permissions.html)不能防御恶意代码。请保留内核文件在应用目录之外。

维护者可用以下命令离线复验内核。测试使用临时回环服务，无需真实密钥或模型。

~~~sh
node test/harness.test.mjs --archive ../room-core/local.dsh.json
~~~
