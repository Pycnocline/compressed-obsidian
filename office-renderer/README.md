# 可选 Office 排版模块

插件默认不向外部服务发送文档，也不内置大型 Office 排版引擎。

## 桌面端（离线）

安装 [LibreOffice](https://www.libreoffice.org/download/download-libreoffice/)，在插件设置 → 编辑器 → Office 文档排版中选择「自动（优先本机排版）」。重新打开 Office 文件即可。插件会将文件副本放入系统临时目录，使用独立 LibreOffice 配置进行 PDF 排版，转换完成后清理临时目录。原文件不会被转换覆盖。

## 手机及多设备（可选自托管）

手机不能直接调用桌面 LibreOffice。可在受信任的服务器上部署 Gotenberg（内含 LibreOffice）：

1. 将本目录复制到服务器，在本目录创建不提交到 Git 的 `.env`，配置 `OFFICE_USERNAME`、`OFFICE_PASSWORD`（使用独立的强随机密码）。
2. 执行 `docker compose up -d`。默认仅绑定服务器的 127.0.0.1:31987。
3. 用可信 HTTPS 反向代理转发 **POST /forms/libreoffice/convert**（仅开放这一转换接口），设置请求大小与超时限制，并保留认证头。不要将未认证的 Gotenberg 端口直接暴露到公网；部署在私有网络并限制容器出站网络更佳。请按需安装合法授权的文档字体，定期更新镜像及校验摘要。
4. 插件设置 → 编辑器 → Office 文档排版 → 选择「自托管 LibreOffice / Gotenberg」，填写 HTTPS 基础地址，保存 Basic 或 Bearer 认证头。使用内置 Basic 认证时，认证头为 `Basic <Base64(username:password)>`（Base64 不是加密，必须使用 TLS）。重新打开文档。

配置服务后，预览时文档原始字节将发送到该服务。服务需被视为能读取明文文档的可信设备，不能替代端到端加密同步。插件只在会话内缓存转换后的 PDF，不写入 Vault；不要为转换容器挂载 Vault。反向代理也应禁用请求正文日志。

## 格式与限制

- DOCX、XLSX、PPTX、RTF，以及 DOC、XLS、PPT、ODT、ODS、ODP 使用 LibreOffice 实际排版，生成的 PDF 在插件的连续阅读器中预览。电子表格按打印区域及页面设置预览。
- DOCX、XLSX、PPTX 另有现有的快捷编辑器，保存后在原格式中更新受支持的内容；旧版 Office 和 ODF 只读预览。完整排版修改请打开外部 Office 应用。
- 未安装/未配置排版引擎时，受支持的 Office 格式仍提供轻量近似预览（设置中说明其局限，阅读界面不显示常驻提示）。LibreOffice 与 Microsoft Office 并非完全相同，缺失字体、特殊对象及复杂格式会影响还原。
- PDF 无需该服务；优先利用 Obsidian 自带 PDF.js 和可用的本地字节范围读取。较旧宿主不能分段读取时，可能采用普通 URL 读取或原生 PDF 查看器。插件的编辑限制为 100 MiB；可流式读取的 PDF 预览不受此编辑限制。
