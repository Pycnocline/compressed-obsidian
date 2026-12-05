# 终端运行端

本功能与 ACP 智能体协作独立。终端直接执行原版系统程序，不调用模型 API，也不会将终端画面解析为 ACP 消息。

## 本机桌面

- 通过终端侧栏或命令面板的“打开终端”进入终端。打开面板本身不会启动 helper；点击“授权并连接本机终端”才会启动。
- 安装 Node.js 22 或更新版本，并让 Obsidian 可以在 PATH 中找到它。Windows 要求 ConPTY（Windows build 18309 或以上）。Windows x64/ARM64、macOS x64/ARM64 通过锁定的 node-pty 1.1.0 上游预编译文件分发；Linux 使用构建机上的原生构建产物，要求相容的系统 ABI 和架构。无法加载原生模块时显示错误，不降级为普通管道 shell。
- BRAT 仅安装 main.js / styles.css / manifest.json。构建时将 node-pty 的运行时 JavaScript、许可证、对应 ConPTY 原生模块及 DLL/EXE 打包进 main.js，排除调试符号和 WinPTY 回退。首次连接按**外部 Node 的平台与架构**将相应归档展开到独立临时目录。Obsidian/Electron 不加载 .node 文件，使用者不需要 npm、Visual Studio 或本地 C++ 编译器。xterm.js 与 FitAddon 通过既有离线按需加载机制加载。
- 选择已探测到的 PowerShell、pwsh、CMD、WSL（仅探测启动器）、bash、zsh、sh、Codex CLI 或 Claude Code CLI。CLI 需要用户自己按官方方式安装和认证；启动预设不读写登录凭据、不改动 CLI 的权限模式。也可在普通 shell 内启动任意已安装 CLI。
- xterm.js 提供 VT/TUI、选择、光标、中文 IME、滚动与字体缩放。侧栏尺寸变化通过 FitAddon 转换为 PTY 行列；Ctrl+C 发送真实 ETX（不是取消 API 请求）。手机端也提供 Ctrl+C 按钮。显示退出码，多会话可切换和分别关闭。
- 默认初始工作目录为当前 vault 的真实磁盘目录。**这是系统终端，不是沙箱；命令可以访问当前系统账户可以访问的所有文件，也不会经过笔记副本、审查或三方合并。** 独立授权不等于 OS 沙箱。终端不使用 Agent/sync 令牌。

## 独立远端和 Termux

同一协议可由独立 helper 提供。当前移动端没有直接启动系统子进程的能力，必须由用户自己启动伴侣或连接可信远端。Termux/Android 和 iOS 的真机可用性尚未确认；不承诺 node-pty 的 Android 原生编译支持或 Obsidian WebView 的回环连接。

在支持 node-pty 的主机上将发布资产 terminal-server.mjs 放入独立目录，安装固定版本的 node-pty：

```sh
npm install --save-exact node-pty@1.1.0
```

设置 CW_TERMINAL_TOKEN（至少 32 个字符的独立随机令牌）、CW_TERMINAL_ROOT（绝对的初始工作目录），按需设置 CW_TERMINAL_PORT（默认 31990），然后运行：

```sh
node terminal-server.mjs
```

源代码仓库内可用 npm ci 和 npm run terminal:server。helper 仅允许 127.0.0.1 或 ::1 监听。跨设备使用时通过受信 TLS 反向代理或 SSH 隧道，并为不同信任域启动不同实例、使用不同 token。终端面板接受 HTTPS 或回环 HTTP 地址，令牌只保留在当前连接内，不自动读取 ACP/sync 密钥。持有同一个终端令牌的客户端属于同一终端信任域，可以访问该实例所有会话。

Termux 应通过手动启动兼容的 PTY helper（或未来的 Termux 专用实现）连接回环；不会通过 Android 权限绕过调用其他应用。iOS 可使用可信远端 PTY，不将 a-Shell 外部命令冒充嵌入 PTY。

## 协议 v1

使用独立 Bearer token，所有响应 JSON / no-store。客户端基于 requestUrl 的双向增量传输：写入按顺序合并小批量发送，不自动重试可能已执行的输入；读取基于输出游标，可重试及恢复。UTF-8 数据及 VT 控制序列不被解析或改写；xterm 的二进制事件使用 Latin-1 逐字节映射。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | /v1/terminal/health | 协议、PTY 能力、设备、平台、初始目录、已安装预设 |
| GET | /v1/terminal/sessions | 当前实例会话 |
| POST | /v1/terminal/sessions | profile、cols、rows |
| GET | /v1/terminal/sessions/:id?after=0 | 游标、输出 data、gap、退出状态 |
| POST | /v1/terminal/sessions/:id/input | data、binary |
| POST | /v1/terminal/sessions/:id/resize | cols、rows |
| DELETE | /v1/terminal/sessions/:id | 关闭并回收 PTY |

每实例最多 8 个会话，每会话最多保留 1 MiB 近期输出，单次读最多 256 KiB，单次输入最多 64 KiB；超过缓存会明确标记 gap 并重置终端显示，而非静默丢失。默认 15 分钟无访问回收会话。远端断开保留会话直至空闲回收，重新连接可回放剩余输出；本机关闭侧栏或卸载插件则通过父进程 stdin EOF 停止专用 helper 并回收 PTY。不能保证杀死用户主动脱离控制终端的后台进程。

## 回归测试

- npm test：协议验证、独立权限、输出游标和缓存边界、UTF-8/二进制输入、尺寸、退出和空闲回收等。
- npm run test:terminal-native：从**实际分发归档**展开到隔离 helper 目录，使用真实 PTY 与系统 shell 测试 Unicode、ANSI、调整尺寸、Ctrl+C、SIGINT、退出码和父进程关闭回收。GitHub Actions 包含 Windows Node 22 / ConPTY 测试。
- OBSIDIAN_TEST_EXECUTABLE=/path/to/obsidian npm run test:terminal-ui：真实 Linux Obsidian 桌面宿主，通过 CDP 测试打开面板不自动授权、xterm、中文合成事件、缩放、Ctrl+C、多会话和回收。CDP 模拟组合输入不等于物理 Windows 中文输入法测试。
- Windows 真实 Obsidian 桌面、原版 Codex/Claude Code 登录后的完整会话、ARM64/macOS、Android Termux/iOS 真机仍需各自验收。未测试的能力不标记为通过。
