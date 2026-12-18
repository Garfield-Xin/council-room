# 构建便携包

普通用户只需解压后阅读根目录的 START.html。下列命令供发布维护者在源码根目录运行。四端构建使用 macOS、Apple 命令行工具、Node.js 26、Python 3.9+ 和 curl。

先选一个全新的空白目录作为 runtime。第一条命令按白名单准备干净的运行文件，随后请检查文件内容与脱敏情况。运行目录、下载缓存和发布目录相互独立。不要把整个仓库或自己的数据目录交给打包工具。

~~~sh
node scripts/stage.mjs ../runtime
python3 pack/build.py fetch --cache ../node-cache
python3 pack/build.py build --cache ../node-cache --runtime ../runtime --out ../release
python3 pack/build.py verify --cache ../node-cache --runtime ../runtime --out ../release
(cd ../release && shasum -a 256 -c SHA256SUMS.txt)
~~~

运行目录只放 server.mjs、package.json、LICENSE、LICENSE.lucide、START.html、lib、web，可另附 THIRD_PARTY.md。START.html 需能独立打开。lib 只接收 .mjs 文件和指定的 lib/antigravity_agent.py。`ASK-AI.txt` 随包附带，最外层另有中文文件名的同一份提示词。包中不含 Python 解释器、可选的 Harness 内核归档或第三方账号配置。

只有 fetch 下载文件。它核对 [Node.js 26.15.1 LTS 官方摘要](https://nodejs.org/dist/v26.15.1/SHASUMS256.txt)和[仓库固定值](node-v26.15.1.sha256)。升级时请同时核对[官方发行说明](https://nodejs.org/en/blog/release/v26.15.1)。build 和 verify 离线复核原包、Node 二进制、许可、应用文件和可执行权限。摘要校验不能确证发布者身份。

默认生成 darwin-arm64、darwin-x64、win-x64、linux-x64 四个 ZIP 与 SHA256SUMS.txt。单独构建可在三条 Python 命令加相同的 --target 选项，每次构建覆盖同名 ZIP 并重写摘要清单。macOS 包保留 Node 的原始签名，应用本身仅作本地签名，未获 Apple 公证。Windows 双击脚本未签名，node.exe 保持官方原样。发布前请分别在目标平台验证启动和退出。

四份 ZIP 核对完毕后，可用 `python3 -B pack/share.py ../release ../Council-Room.zip` 制作供转发的合包。合包里保留各平台 ZIP 原件、摘要、离线说明和 AI 提示词。Windows 可在普通用户环境下使用[本机检查脚本](check-windows.ps1)，详见[复验步骤](../docs/verification.md)。
