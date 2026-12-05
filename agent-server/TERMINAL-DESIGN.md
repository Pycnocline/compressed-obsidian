# 本机终端与原版 Agent 集成调研

状态：2026-12-04 的设计提案。终端 v1 的当前实现、使用方法及验证边界见 [TERMINAL.md](TERMINAL.md)。下文保留设计阶段的基线及路线，不作为当前实现状态。

## 当前实现

- `src/agent-transport.ts` 的 LocalAgentRunner 已能在桌面启动本机 Node.js 22 运行端（随机回环端口、随机令牌、父进程退出回收），通过 ACP 适配器运行真实 CLI 智能体；手机选择本机且不能启动子进程时目前会退回插件内 JS 智能体。
- 插件内 JS 模式使用模型 API，只提供授权笔记工具，不是 Claude Code/Codex 本体。远程运行端同样提供 ACP 会话。
- 已有笔记副本、审查、三方合并及 Lexical/Yjs 应用机制，应保留。PTY 终端与原版 CLI 进程管理尚未实现。

## 目标架构

侧栏提供「终端」和「智能体」两个页面，共用运行位置、会话管理及设备连接配置，但不混用数据协议：

- 终端：xterm.js 渲染；运行端拥有 PTY，支持双向字节流、调整行列、ANSI/TUI、中文输入、Ctrl+C、退出状态、多会话和重连。明确显示运行设备及工作目录。前端组件本身不具备 OS shell 能力。
- 智能体：保留 ACP 兼容，优先评估 Codex App Server（JSONL/stdin/stdout、结构化事件、权限审批、会话恢复），Claude Code 使用 ACP 或正式 Agent SDK。使用已安装 CLI 的正常登录流程，不提取或迁移登录凭据，不解析终端画面作为结构化 API。
- 运行位置：桌面本机 / Android Termux / 远程运行端 / 纯 API。无法启动本机后端时应明确报错和可选后端，不静默变更执行模式。
- 运行端先做能力协商（PTY、可用 shell、可用 CLI、协议版本）。桌面复用现有 LocalAgentRunner 进程生命周期，Termux 和远端由明确授权的独立运行端提供同一接口。不要为远程服务器现有 Agent token 自动增加终端权限。
- Agent 默认仍使用笔记副本及审查应用。用户主动选择真实目录打开系统终端时，应清楚说明终端命令会直接修改文件；不能将其描述为沙箱或受审查的修改。

## 平台可行性

| 平台 | 方案 | 边界 |
| --- | --- | --- |
| Windows | 本机 Node helper + node-pty/ConPTY，PowerShell/pwsh/CMD/可选 WSL；原版 Codex、Claude Code | ConPTY 需要 Windows 10 1809+；避免原生模块与 Electron ABI 不匹配；Claude Code 原生 Windows 不提供其 Linux sandbox |
| macOS/Linux | 本机 helper + PTY，bash/zsh 等 | 验证实际安装、版本和权限 |
| Android | Termux 内用户启动本地 helper，Obsidian 侧栏连接认证回环接口；Termux 官方包仓库已有 Codex | 普通插件无法增加 AndroidManifest 权限；RUN_COMMAND 需要宿主声明和用户授权。Termux 进程可能受后台/电池管理影响。Codex 0.172.0 的 managed daemon 存在公开故障，优先试 stdio；Claude Code 有 Android/glibc 兼容问题，PRoot 仅作为待测备选 |
| iOS | a-Shell 外部终端和 Shortcuts 单次命令、文件交换；侧栏使用可信远端 PTY | 普通 Obsidian 插件不能任意启动其他 App 的系统进程。a-Shell WASM 缺少 socket/fork，跨 App 本机桥接和后台存活尚待真机验证，不能承诺原版 CLI 本机持续运行 |

Android 不需要 root 才能运行常规 Termux shell。不要为了自动唤起 Termux 绕过系统权限。第一版可手动启动伴侣运行端；是否能在实际 Obsidian WebView 连接 localhost、传输流及访问共享目录，需要真机验证。iOS 的外部 a-Shell 不是嵌入 Obsidian 的 PTY，不能用它的存在证明本机原版 CLI 可用。

## 实施顺序与验收

1. Windows 桌面优先：探测已安装 shell 和 CLI；真实 ConPTY 会话启动、输入、缩放、关闭清理；用官方安装和认证后的 Codex/Claude Code 实测。Linux/macOS 同一接口。
2. 结构化 Agent：验证 Codex stdio initialize/session/approval；兼容现有 ACP 和笔记审查；明确区别本机 CLI 与模型 API，保持权限和会话状态。
3. Android：Termux 真机上验证 CLI 版本、登录、执行、PTY 字节流、认证回环连接、重连、共享目录访问及后台终止处理；Claude Code 只有实测成功才标记可用。
4. iOS：验证 a-Shell Shortcuts 和文档交互；将可靠的远程终端作为侧栏首选。本机桥接只有在真机验证跨 App 连接、后台限制和会话生命周期后才纳入正式支持。

安全：本地只监听回环并验证随机凭据；远端必须显式开启终端能力、认证及 TLS（或受信 SSH 隧道），按独立信任域隔离运行端。限制会话数、输出缓存、工作目录授权及生命周期；停止/卸载应清理本地子进程。不要默认将任意 shell 执行能力暴露到已有 Agent 或同步接口。保持终端输出与命令审批的区别。

## 调研依据

- [node-pty / ConPTY](https://github.com/microsoft/node-pty)
- [Codex App Server](https://learn.chatgpt.com/docs/app-server)
- [Codex App Server 实现与集成](https://openai.com/index/unlocking-the-codex-harness/)
- [Codex daemon 平台和启动机制](https://github.com/openai/codex/blob/main/codex-rs/app-server-daemon/README.md)
- [Claude Code 原生平台及 Windows 说明](https://code.claude.com/docs/en/setup)
- [Termux Codex 打包脚本](https://github.com/termux/termux-packages/blob/master/packages/codex/build.sh)
- [Termux Codex managed app-server 故障 #33662](https://github.com/termux/termux-packages/issues/33662)
- [Termux RUN_COMMAND 权限](https://github.com/termux/termux-app/wiki/RUN_COMMAND-Intent)
- [Claude Code Android/glibc 问题 #50270](https://github.com/anthropics/claude-code/issues/50270)
- [a-Shell Shortcuts 与 WASM 限制](https://github.com/holzschu/a-shell)

本轮仅完成源代码和上游文档调研，未对物理 Windows、Android、iOS 设备执行 CLI/PTY 真机验收。
