# 社区预览版的发布检查

版本 `0.4.0-beta.1`，2026 年 12 月 18 日。主要验证环境为 Apple 芯片 Mac。以下数字来自隔离测试，不能推算真实服务的延迟、准确率或费用。

## 验证了什么

| 检查 | 结果与范围 |
| --- | --- |
| 单元和集成 | Node.js 24.24.0 与 26.15.1 各连续三轮，每轮 232 项通过，零跳过。 |
| 用户操作 | Edge 与 Playwright WebKit 各 5 组场景、167 项检查。覆盖首次使用、会议、项目私聊、账号切换、独立 API 和语音。 |
| 桌面原对话 | Edge 和 WebKit 各 13 项。核对选择入口、绑定已有对话、首次发言建对话、私聊回读、加密重开和中断恢复。4 次提交，只新建 1 条，重复投递 0 次。 |
| 手机接续 | 解压出的应用分别在 Edge 与 WebKit 跑两端流程。每种引擎下，连接桌面原对话 90 项，普通登录 87 项。用隔离浏览器和本地 HTTPS 模拟配对、插话、叫停、确认、决定、闲置、断线重连、回执丢失、刷新与撤销。 |
| 配对和私网（0.3 版专项） | jsQR 和 ZXing-C++ 各解出 237 个合成二维码。用 [Tailscale 1.106.7](https://github.com/tailscale/tailscale/tree/v1.106.7) 命令行连接模拟的本机服务，核对 Serve 的开启、退出、设置冲突、权限不足及未启用 HTTPS。 |
| Windows x64（0.3 版专项） | 在 macOS 的 Wine 11 兼容环境运行包内的 CMD 和 node.exe。核对启动、一次性入口、临时项目、退出与端口释放。接续、传输和二维码相关的 34 项测试通过。 |
| 布局和无障碍 | 320 到 1440 像素宽，含键盘、中文输入法、深浅色、溢出检查及 axe-core 自动扫描。离线说明页在两种引擎各测六种布局，展开全部问答后核对溢出、网络请求和 axe-core 结果。 |
| 多来源 | 同一轮启动九个模拟接收方，核对密钥归属、默认不跨服务转述、同轮首答隔离。更换同一服务下的工作区后，旧私聊不进入新请求。 |
| 断线与恢复 | 验证无效登录、限额、中断、迟到回复、存档容量、错误口令及用户主动撤回。无完整回执时，界面不会补写答复。 |
| 并发存储 | 两个 Node.js 版本各运行 120 轮，每轮 7 个进程各登记 14 个临时身份。共 23,520 次登记，核对数量、编号和身份唯一性。 |
| 本机 Codex | 在 Mac 运行 Codex 原生程序，用隔离账号和本地模拟模型，核对已有对话被桌面占用时的排队、首次创建、两位成员独立回答及私聊接续。再从另一个进程读回原始问答。早期版本另测过 DeepSeek Harness 和 Antigravity SDK 接本机模拟模型。 |
| 发行 | 白名单只收 46 个运行文件。四个平台校验 Node、许可、文件内容、执行权限和 ZIP 摘要。两次独立构建的四份 ZIP 分别逐字节相同。Apple 芯片版另从解压目录启动、退出并测试浏览器路径。 |

本版重点检查了桌面已占用原对话、账号变化、回执丢失、强制退出和中断。只有原对话、问题和正式答复都能核对时，界面才会显示已核对。重新核对只读记录。测试还检查了手机端无法读取没有分享到当前讨论的桌面历史。

### 还需要实机或用户授权

- 真实 ChatGPT 授权、各家云端模型、原声音质、在线听写、费用与用量扣减。测试中的凭据和回复均为合成数据。
- 真实 Tailscale 私网、手机扫码与蜂窝网络切换。电脑默认仅限本机访问，需要用户主动开启[手机接续](phone.md)。
- 原生 Windows、Linux 和 Intel Mac 上的首次启动与系统安全提示。Windows PowerShell 5.1、默认浏览器唤起和 SmartScreen 尚待实机验证。Mac 未做 Apple 公证，Windows 启动脚本未签名。
- Firefox 无头驱动在本机启动失败，未进入应用。相关环境问题见 [Playwright 记录](https://github.com/microsoft/playwright/issues/42082)。WebKit 自动化结果不能替代 Safari 或手机实机检查。
- 读屏器人工走查、真人可用性访谈和外部安全审计。这里的检查没有第三方认证。

## 复验

用干净的源码目录和 Node.js 24.24.0 或更新的兼容版本。完整检查需要 Python 3.10+ 和 venv。命令均在源码根目录执行。

~~~sh
npm run check
npm test
node scripts/stress.mjs 120
~~~

`check` 检查源码清单、语法、依赖、敏感信息、常见个人路径和图片元数据。截图内容另外人工查看。测试工具只用临时数据。Python 路径可用 `ROOM_TEST_PYTHON` 指定。

**浏览器验证**将开发依赖放在源目录外。以下命令用于 macOS 或 Linux，安装工具和浏览器时需要联网。验证使用独立的浏览器配置和模拟服务。

~~~sh
npm install --prefix ../room-qa --no-audit --no-fund --ignore-scripts playwright@1.62.1 axe-core@4.14.1
../room-qa/node_modules/.bin/playwright install chromium webkit
export NODE_PATH="$(cd ../room-qa/node_modules && pwd)"
ROOM_TEST_ENGINE=chromium npm run test:ui
ROOM_TEST_ENGINE=webkit npm run test:ui
ROOM_TEST_ENGINE=chromium node scripts/desktop.cjs
ROOM_TEST_ENGINE=webkit node scripts/desktop.cjs
# 手机流程还需要 openssl
ROOM_TEST_ENGINE=chromium node scripts/phone.cjs
ROOM_TEST_ENGINE=webkit node scripts/phone.cjs
ROOM_TEST_ENGINE=chromium ROOM_TEST_DESKTOP=1 node scripts/phone.cjs
ROOM_TEST_ENGINE=webkit ROOM_TEST_DESKTOP=1 node scripts/phone.cjs
~~~

可用 `COUNCIL_TEST_BROWSER` 指定已安装的 Edge 可执行文件，或用 `ROOM_ARTIFACTS` 将截图存到源码目录外。用 [Harness 复验命令](../adapters/README.md) 检查单独准备的内核。打包步骤见[构建说明](../pack/README.md)。

**Windows x64 复验**　将已核对摘要的 Windows ZIP 放到源码根目录，在普通用户的 PowerShell 中运行。脚本在临时目录启动应用，检查访问限制和退出，不会登录或发送消息。若系统策略阻止运行，请保留原有安全设置。

~~~powershell
.\pack\check-windows.ps1 -Package .\council-room-0.4.0-beta.1-win-x64.zip -Mode Full
~~~

## 发布判断

- 设计时先列出凭据、私聊、外发和用量边界。参考 [Microsoft SDL 安全测试](https://www.microsoft.com/en-us/securityengineering/sdl/practices/security-testing)，每项都要测拒绝和失败路径。
- 参考 [Google 测试分层](https://testing.googleblog.com/2015/04/just-say-no-to-more-end-to-end-tests.html)，把大多数条件放在单元和集成测试里，浏览器流程覆盖用户最常走的操作。界面检查参照 [Apple 无障碍审查](https://developer.apple.com/documentation/accessibility/performing-accessibility-audits-for-your-app) 和 [W3C 快速检查](https://www.w3.org/WAI/test-evaluate/easy-checks/)。
- 参考 [Google SRE 发布检查](https://sre.google/sre-book/reliable-product-launches/)，验证产物、记录未覆盖项并保留回退方式。账号串用、未经确认的外发或收费、丢失记录、发布包混入敏感文件，都应停止发布。
- 预览版不自动更新。发现回归先暂停分发有问题的版本，保留受影响版本号，退出后备份本机数据。已有可用旧版时，在隔离副本上验证兼容性再恢复。没有可用旧版时先停用，保留原件。修复后把触发条件加入测试，再重做检查。

[查看窄屏布局](phone.png) · [返回首页](../README.md)
