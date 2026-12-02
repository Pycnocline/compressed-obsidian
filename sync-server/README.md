# Compressed Obsidian 同步服务

这是单进程、支持多认证账号的加密对象仓库服务，可在局域网或 HTTPS 反向代理后运行。客户端在上传前加密文件内容及路径；服务器不需要加密口令。不要让多个服务进程同时写入同一数据目录。

## Docker Compose

在此目录运行（凭证通过本机环境变量或不提交的 .env 设置）：

```sh
export SYNC_USERNAME=sync
read -r -s SYNC_PASSWORD
export SYNC_PASSWORD
docker compose up -d --build
```

默认仅绑定 127.0.0.1:8787。远程设备应使用 HTTPS 反向代理，转发 GET、HEAD、PUT、DELETE 和 If-Match/If-None-Match 头，保留 ETag；请求体上限至少 129 MiB，禁止缓存。仅在可信局域网中可显式设置 SYNC_BIND=0.0.0.0，并限制防火墙访问；HTTP 会暴露 Basic Auth 凭证和流量元数据。

多账户部署时，在本机配置目录创建 `accounts.json`，内容为对象数组，每项包含 `username`、`password`、`vaults`（授权仓库名数组，`["*"]` 代表全部仓库）。设置 `SYNC_ACCOUNTS_FILE=/config/accounts.json`，必要时用 `SYNC_CONFIG_DIR` 指定宿主机配置目录。该文件不会写入镜像，请限制本机访问权限，同时确保容器运行用户可读。多账户文件优先于单账号环境变量。

不使用 Docker 时：

```sh
export SYNC_ROOT=/path/to/private/sync-data
export SYNC_USERNAME=sync
read -r -s SYNC_PASSWORD
export SYNC_PASSWORD
node server.mjs
```

## 客户端

打开 Compressed Obsidian 的“同步与备份”。自托管地址为 `https://your-host/vault/my-vault/`（仓库名仅允许字母、数字、下划线和短横线）。其他 WebDAV 服务必须预建专用空目录，并通过客户端的强 ETag/条件写入能力测试。同一仓库的设备使用相同地址及强加密口令，可使用各自授权的账号。先备份，再测试连接，再手动同步确认两端状态。自动任务默认关闭。

备份包括普通可见文件和工作台索引，可选配置和社区插件备份。普通同步不下发社区插件可执行代码；经本机明确授权的插件可从 Obsidian 社区官方发布源安装对应版本，并按需同步启用状态及配置。历史对象不会进入 Obsidian 的文件索引。已打开的文件、关联重命名冲突会延后或要求人工处理。首次同步不把另一端缺少的文件当成删除。自动备份保留策略仅清理定时快照，不影响手动、恢复前等快照。服务器端历史只追加，尚无自动远端清理；请定期在服务停写时备份完整持久卷。设备本地备份未加密。单文件及 ZIP 未压缩内容当前限制为 128 MiB。局域网使用此服务并不等于 P2P 或多人字符级协作。
