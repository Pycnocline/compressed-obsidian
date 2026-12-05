# 智能体协作运行端

Compressed Obsidian 支持三种执行模式：插件内本机智能体、桌面原版 CLI（ACP）、远程 ACP。用户可按使用场景选择；本机智能体不是原版 Claude Code/Codex。

## 本机智能体（手机与电脑）

默认关闭智能体协作。在设置 → 智能体协作中开启总开关后，选择运行位置。无需 Node.js、CLI 或 Agent Server。设置 → 智能体协作 → 运行位置 → 模型 API（全平台），配置 OpenAI/兼容 Chat Completions API 或 Anthropic Claude Messages API、API 基础地址、支持工具调用的模型 ID 及 API 密钥。API 密钥存入当前设备的 Secret Storage，模型订阅和 API 计费独立。

连接后自动创建或恢复本机内存会话。默认按当前笔记与当前虚拟项目自动确定上下文；可以切换当前笔记、项目或手动附加模式。模型通过 list_notes/read_note 按需读取授权范围的笔记，通过 replace_text/create_note 提出修改。笔记正文仅在工具读取后或明确附加选区时发送至已配置模型 API；未共享的项目外笔记不进入上下文。所有修改经差异审查后通过现有编辑器/同步机制应用。已读取的笔记保留在该会话；如需隔离不同任务，创建新会话。

运行时完全由插件 JavaScript 执行，不调用系统进程或文件系统 API。支持逐工具状态更新；目前 Obsidian requestUrl 不提供模型 token 流式响应，单次模型请求返回后显示文本；取消后忽略尚未返回的响应。暂不支持系统终端、原版 CLI 订阅认证或跨设备恢复本机会话。

## ACP 模式

通过 [Agent Client Protocol（ACP）](https://agentclientprotocol.com/) 与实际运行的 Claude Code、Codex、OpenCode 及其他兼容智能体交互。适配器负责模型、登录及工具执行，不需要将模型 API 密钥提供给 Obsidian。

## 桌面本机

1. 安装 Node.js 22 或更新版本。确认桌面应用可找到 node 和智能体适配器（PATH）。
2. 根据需要安装适配器。本版本验证的包版本：

   ```sh
   npm install -g @agentclientprotocol/claude-agent-acp@0.114.0 @agentclientprotocol/codex-acp@2.13.0
   ```

3. 在本机按对应提供商的文档完成登录。Claude Code 可使用其官方 CLI 的登录流程；Codex 可使用官方 Codex CLI 的 `codex login`。API 密钥也可在运行端环境中配置。运行端不会代替用户登录或管理订阅。参见 [Claude Code ACP](https://github.com/agentclientprotocol/claude-agent-acp) 和 [Codex ACP](https://github.com/agentclientprotocol/codex-acp)。
4. 打开 Compressed Obsidian 设置 → 智能体协作 → 本机桌面。通过命令面板的「打开智能体协作」或机器人图标打开右栏，点击连接、新会话，选择智能体。

本机模式在连接时启动随插件发布的 Node.js 运行端，使用随机回环端口及访问令牌，不需要额外运行服务器。不随插件打包 Claude/Codex 本体。关闭插件后，本机运行端及会话结束。

## 可选：手机 / 多设备共享原版 CLI 运行端

手机端无法直接启动原版 Node.js/CLI 进程；如果需要原版 CLI 而不是插件内智能体，可使用有 Node.js 和已登录 ACP 适配器的可信电脑或服务器。可下载 Release 中的 `agent-server.mjs`，或者从源码运行 `agent-server/server.mjs`。

运行端默认仅监听 127.0.0.1:31989。请通过服务管理器注入长度至少 32 字符的强随机 `CW_AGENT_TOKEN`；不要将真实令牌写入仓库、命令历史或公开日志。

| 环境变量 | 含义 |
| --- | --- |
| CW_AGENT_TOKEN | 必填，运行端 Bearer 访问令牌 |
| CW_AGENT_HOST | 监听地址，默认 127.0.0.1 |
| CW_AGENT_PORT | 监听端口，默认 31989 |
| CW_AGENT_ROOT | 可选，临时工作目录的父目录 |
| CW_AGENT_PROFILES | 可选，运行端管理员配置的 ACP 智能体 JSON 对象 |

例如通过已设置令牌的专用服务账户运行：

```sh
node agent-server.mjs
```

在可信反向代理中配置 HTTPS 并转发至回环端口。不要直接向公网开放无 TLS 的服务。各客户端设置 → 智能体协作 → 远程运行端，填写相同 HTTPS 地址和访问令牌。共享工作区标识默认根据已配置同步仓库自动生成（没有同步仓库时使用本机独立标识）；可手动填写旧会话标识以继续使用已有远程会话。令牌仅保存在各设备的 Obsidian Secret Storage。连接后可选择同一会话，在设备之间继续对话、处理授权和审查。不同 Vault 应使用不同工作区标识；标识仅用于分组，不是独立访问权限。持有同一令牌的客户端均属于信任域，互不信任的用户应运行独立实例。

管理员可配置其他 ACP v1 适配器，例：

```json
{"my-agent":{"name":"My ACP agent","command":"/absolute/path/to/adapter","args":[]}}
```

仅服务端配置的可执行文件可被启动。远端不能通过请求任意指定启动命令。默认配置包括 Claude Code、Codex、OpenCode（OpenCode 需另行安装）。

## 协作方式与边界

- 自动共享当前笔记，或选择项目范围、手动附加笔记和选区，然后发送任务。发送时取编辑器中的最新 Markdown 内容；没有附加的笔记不会主动发送。共享上下文每轮发送前刷新。
- 运行端在临时工作区复制共享的 Markdown，提供 CW_CONTEXT.json（实际路径、逻辑标题、虚拟位置）及 AGENTS.md / CLAUDE.md 项目规则。与 [Obsidian 官方 skills](https://github.com/obsidianmd/obsidian-skills) 的 Markdown / wikilink / YAML 约定配合，不需要调用 Obsidian CLI 操作真实 Vault。
- 右栏显示实时输出、计划、工具状态、适配器提供的模型选项及权限请求。客户端不提供自动放行或绕过审批的选项，实际工具权限仍取决于适配器自身设置。
- 智能体修改先进入临时区，显示差异；稳定的修改可在任务执行时审查应用。对已有笔记进行版本校验和保守的三方合并，独立行修改合并、重叠修改拒绝覆盖。对实时协作中的富文本使用原有 Lexical/Yjs 编辑通道，避免直接覆盖磁盘。允许批准新建普通 Markdown，不自动删除笔记、重命名或修改内部资源目录。
- 各会话最多共享 64 篇笔记、2 MiB，总计最多 8 个会话；单篇上限 256 KiB。暂不支持二进制附件/Office 编辑、独立交互式 PTY 终端。服务退出或空闲回收后，会话和未应用修改不会由本运行端恢复（空闲回收时间 8 小时）。
- 临时工作区隔离**不是操作系统沙箱**。受信任的 ACP 进程拥有运行账户的系统权限；不要配置跳过权限提示的适配器，也不要使用 root。建议专用低权限系统账户或隔离容器，不挂载真实 Vault；通过服务账户控制凭据和网络。模型供应商和运行端可接触明确共享的明文，远程访问必须使用可信 HTTPS 代理。不要附加不希望交给智能体的私密笔记。

## 独立终端

真实系统终端（PTY/ConPTY）使用独立运行端及独立授权；参见 [终端运行端](TERMINAL.md)。不得复用智能体令牌。
