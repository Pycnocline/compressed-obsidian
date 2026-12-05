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

## 已知剩余问题与取舍

官方完整扫描仍有大量历史类型、风格和兼容性诊断；不能将通过 API 版本门禁等同于全部 lint 清零。

| 项目 | 当前结论 |
| --- | --- |
| 最低版本 | manifest 仍为 1.8.7；本轮增加真实旧宿主的基础导出和设置检查。其他功能的全量版本矩阵未完成。 |
| 移动 Safari | 自有源码仍有正则 lookbehind；iOS 16.4 以下不承诺支持。Electron 移动仿真不是 iOS/Android 真机。第三方依赖也需单独审计。 |
| 弹出窗口 | 本轮只修复操作面板的一部分 DOM 归属；其他 document、window、计时器和跨窗口类型诊断仍需分模块验证。 |
| 内部接口 | 文件树、标题、原生工具栏等替换功能仍有 DOM/内部 API 耦合。宿主更新可能破坏这些功能，必须维持真实宿主回归。 |
| 主题/无障碍 | 没有完成所有社区主题、高对比模式、键盘和屏幕阅读器全量验收。 |
| 导出 HTML | 原始 HTML 进入不挂载的 inert template，再经过元素、属性和链接白名单复制；仍有静态分析诊断，不能仅凭规则名称判定安全漏洞已存在或已消除。 |
| 样式注入 | 初始化标题保护仍有同步 style 元素注入，避免宿主晚加载 CSS 时短暂展示原始标题；需要先验证启动时序才可移除。 |
| 回收站 | 同步与迁移显式使用库内回收站避免跟随永久删除偏好；这三处规则提示暂保留，后续评估官方 fileManager.trashFile 与恢复语义。 |
| 社区目录 | 现有插件 ID/名称包含 Obsidian，存在命名规范问题。不能直接改 ID，否则影响已有 BRAT 安装及插件数据路径。自动社区插件同步、执行外部程序、离线压缩依赖加载等也需要对照提交政策单独评估。此次不申请上架。 |

## 检查命令

- `npm run lint:obsidian`：完整官方规则扫描，仍有历史诊断。
- `npm run lint:compat`：运行扫描并阻止未保护的宿主 API 版本使用与解析错误。
- `npm test`：单元测试。
- `npm run test:export-ui-host`：真实宿主中比较编辑器和工作台导出面板、返回行为、移动端不同视口、宿主事务标注和 Node 依赖警告。
- `npm run test:export-host`：真实宿主中的文件输出与内容回归。

旧宿主可设置 `CW_EXPECT_LEGACY=1` 检查 Secret Storage 缺失和明文保存保护；`CW_WIDTH=402` 限制视口矩阵。测试依赖 `OBSIDIAN_TEST_EXECUTABLE` 指向隔离的 Linux Obsidian 安装。

## 参考

- [Plugin guidelines](https://docs.obsidian.md/Plugins/Releasing/Plugin+guidelines)
- [Mobile development](https://docs.obsidian.md/Plugins/Getting+started/Mobile+development)
- [Pop-out windows](https://docs.obsidian.md/Plugins/Guides/Pop-out+windows)
- [Manifest](https://docs.obsidian.md/Reference/Manifest)
- [Developer policies](https://docs.obsidian.md/Developer+policies)
- [Official ESLint plugin](https://github.com/obsidianmd/eslint-plugin-obsidianmd)
