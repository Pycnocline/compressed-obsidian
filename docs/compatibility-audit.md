# 插件规范与兼容性审计

本轮以 Obsidian 官方开发文档、官方 `eslint-plugin-obsidianmd` 0.6.0、已打包插件及真实 Electron 宿主为依据。检查范围为插件源码、manifest、依赖打包、导出入口和已知宿主兼容点；不是全面安全审计，也不是社区目录审核通过证明。

## 已修复

- 编辑器、文件菜单、资源工作台、组织及多选共用 ExportPanel。桌面使用 Modal，移动端使用原生右抽屉；返回时恢复先前展开的工作台。保留原生 PDF 命令和插件命令 ID。
- 读出当前活动 Markdown 编辑器中尚未保存的内容优先于其他编辑器或磁盘；去重导出目标，防止取消后旧任务覆盖新结果。进度增加无障碍标签。
- Obsidian 宿主 CodeMirror 扩展使用宿主的 state 和 view 模块；独立嵌入式编辑器仍打包自己的实例。同步写入的 addToHistory 标注通过宿主事务验证。
- JSZip 浏览器 UMD 的 Node 外部 require 回退被隔离，避免移动端加载 stream 的宿主警告。
- 原生设置页 render 回调统一丢弃链式 Setting 对象的返回值，防止宿主关闭设置时误将其当作清理函数执行。
- 1.13.0 原生 SettingPage 和 1.11.4 Secret Storage 显式版本保护，老版本保留原设置页与临时同步会话凭据；模型 API / 远程运行端密钥不会降级为明文。
- 移动端不支持桌面 CLI 时明确提示，保留真实配置值，不自动切换为模型 API。
- InlinePanel 以活动窗口 Document 建立 DOM，跨窗口元素类型使用 Obsidian 的 instanceOf。
- 持续集成运行官方 API 版本检查及导出入口的真实宿主测试。

## 全量规范修复与边界

官方 ESLint 扫描曾报告 974 项错误、220 项警告。本轮清理全部诊断，并将 CI 门禁提升为 `npm run lint:obsidian -- --max-warnings 0`，不删除、不降级规则，不添加忽略注释。

- 自有源码移除 lookbehind；跨窗口 DOM、监听生命周期和计时器归属按宿主窗口处理。替换废弃接口，保留低版本能力保护。
- 对外部数据及桌面模块使用明确类型及运行时校验；修复隐式不安全类型、异常吞没及无效 Promise 用法。导出 HTML 经过 DOMPurify 与原有链接过滤。常规静态样式进入样式表。
- manifest 的显示名改为 Compressed Workspace，保留 compressed-obsidian 插件 ID、安装路径及数据格式；仓库名称不变。
- 同步自动移除属于可恢复移动：保留原始内容及路径于本地隐藏目录 `.compressed-workspace-recovery/sync/<uuid>/`，不将该目录纳入同步或工作台索引。迁移确认后遵循宿主回收站偏好，迁移前已有恢复副本。
- 移动端工作台增加实际滚动末尾间距：至少 32px，随宿主安全区增加；虚拟列表行偏移不变。

完整扫描的范围为插件源码、manifest、package.json、LICENSE；不等同于所有服务端代码、第三方依赖安全审计或官方社区插件目录审核。旧 Safari/WKWebView、Android/iOS 真机、全量主题及辅助技术仍需真实设备验收。内部工具栏和工作台替换仍依赖宿主 DOM，持续使用宿主回归监测。最低宿主版本维持 1.8.7。

## 检查命令

- `npm run lint:obsidian`：完整官方规则扫描，CI 要求零错误、零警告。
- `npm run lint:compat`：运行扫描并阻止未保护的宿主 API 版本使用与解析错误。
- `npm test`：单元测试。
- `npm run test:export-ui-host`：真实宿主中比较导出面板、移动端滚动末尾可达性、可恢复移除、宿主事务标注和 Node 依赖警告。
- `npm run test:export-host`：真实宿主中的文件输出与内容回归。

旧宿主可设置 `CW_EXPECT_LEGACY=1` 检查 Secret Storage 缺失和明文保存保护；`CW_WIDTH=402` 限制视口矩阵。测试依赖 `OBSIDIAN_TEST_EXECUTABLE` 指向隔离的 Linux Obsidian 安装。

## 参考

- [Plugin guidelines](https://docs.obsidian.md/Plugins/Releasing/Plugin+guidelines)
- [Mobile development](https://docs.obsidian.md/Plugins/Getting+started/Mobile+development)
- [Pop-out windows](https://docs.obsidian.md/Plugins/Guides/Pop-out+windows)
- [Manifest](https://docs.obsidian.md/Reference/Manifest)
- [Developer policies](https://docs.obsidian.md/Developer+policies)
- [Official ESLint plugin](https://github.com/obsidianmd/eslint-plugin-obsidianmd)
