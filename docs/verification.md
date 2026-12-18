# 社区预览版的发布检查

版本 `0.2.0-beta.1`，2026 年 12 月 18 日。主要验证环境为 Apple 芯片 Mac。以下数字来自隔离测试，不能推算真实服务的延迟、准确率或费用。

## 验证了什么

| 检查 | 结果与范围 |
| --- | --- |
| 单元和集成 | Node.js 24.24.0 与 26.15.1 各连续三轮，每轮 198 项通过，零跳过。 |
| 用户操作 | Edge 与 Playwright WebKit 各 5 组场景、167 项检查。覆盖首次使用、会议、项目私聊、账号切换、独立 API 和语音。 |
| 布局和无障碍 | 320 到 1440 像素宽，含键盘、中文输入法、深浅色、溢出检查及 axe-core 自动扫描。离线说明页另测两种引擎六种布局。 |
| 多来源 | 同一轮启动九个模拟接收方，核对密钥归属、默认不跨服务转述、同轮首答隔离。更换同一服务下的工作区后，旧私聊不进入新请求。 |
| 断线与恢复 | 验证无效登录、限额、中断、迟到回复、存档容量、错误口令及用户主动撤回。无完整回执时，界面不会补写答复。 |
| 并发存储 | 两个 Node.js 版本各运行 120 轮，每轮 7 个进程各登记 14 个临时身份。共 23,520 次登记，核对数量、编号和身份唯一性。 |
| 可选程序 | 真实 Mac Codex 原生程序连接模拟上游，11 组新建、续聊、停止、重建和清理检查。DeepSeek Harness 与 Antigravity SDK 分别接本机模拟模型，检查请求与退出。 |
| 发行 | 白名单只收 38 个运行文件。四个平台校验 Node、许可、文件内容、执行权限和 ZIP 摘要。两次独立构建比对。Apple 芯片版另从解压目录启动、退出并测试浏览器路径。 |

测试覆盖制造异常后的处理。复测中发现并修复的问题包括换工作区后带上旧私聊、限额时叫停按钮消失、满存档恢复失败、将模型中间说明算作答复，以及并发打开时误判已删除的 SQLite 日志。

### 还需要实机或用户授权

- 真实 ChatGPT 授权、各家云端模型、原声音质、在线听写、费用与用量扣减。测试中的凭据和回复均为合成数据。
- Windows、Linux 和 Intel Mac 上的首次启动与系统安全提示。Mac 未做 Apple 公证，Windows 启动脚本未签名。
- Firefox 无头驱动在本机启动失败，未进入应用。相关环境问题见 [Playwright 记录](https://github.com/microsoft/playwright/issues/42082)。WebKit 自动化结果不能替代 Safari 或手机实机检查。
- 读屏器人工走查、真人可用性访谈和外部安全审计。这里的检查没有第三方认证。社区版仅供本机使用。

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
~~~

可用 `COUNCIL_TEST_BROWSER` 指定已安装的 Edge 可执行文件，或用 `ROOM_ARTIFACTS` 将截图存到源码目录外。用 [Harness 复验命令](../adapters/README.md) 检查单独准备的内核。打包步骤见[构建说明](../pack/README.md)。

## 发布判断

- 设计时先列出凭据、私聊、外发和用量边界。参考 [Microsoft SDL 安全测试](https://www.microsoft.com/en-us/securityengineering/sdl/practices/security-testing)，每项都要测拒绝和失败路径。
- 参考 [Google 测试分层](https://testing.googleblog.com/2015/04/just-say-no-to-more-end-to-end-tests.html)，把大多数条件放在单元和集成测试里，浏览器流程覆盖用户最常走的操作。界面检查参照 [Apple 无障碍审查](https://developer.apple.com/documentation/accessibility/performing-accessibility-audits-for-your-app) 和 [W3C 快速检查](https://www.w3.org/WAI/test-evaluate/easy-checks/)。
- 参考 [Google SRE 发布检查](https://sre.google/sre-book/reliable-product-launches/)，验证产物、记录未覆盖项并保留回退方式。账号串用、未经确认的外发或收费、丢失记录、发布包混入敏感文件，都应停止发布。
- 预览版不自动更新。发现回归先暂停分发有问题的版本，保留受影响版本号，退出后备份本机数据。已有可用旧版时，在隔离副本上验证兼容性再恢复。没有可用旧版时先停用，保留原件。修复后把触发条件加入测试，再重做检查。

[查看窄屏布局](phone.png) · [返回首页](../README.md)
