【脚本能做什么】

- JavDB / JavBus / JavLibrary 等详情页：显示 Emby、Jellyfin、飞牛、WebDAV 匹配按钮，点一下就能播放。
- 列表页：已经入库的影片显示角标，方便看出哪些已经下载过。
- Ark 离线：磁链旁边出现「Ark离线」按钮，详情页也能手动推送。推送后会自动整理、改名、生成 STRM。
- 演员文件夹匹配：自动按演员名找 115 里的演员文件夹；多个演员会显示全部，默认选第一个，点其他演员就能切换。

【Ark 离线后端】

Ark 离线需要先部署后端：https://github.com/Ouyangyouzi/Ark-push

它负责连接 LitePan、115 离线下载、搜索索引、演员目录和 STRM 生成。

【后端安装】

1. 先装好 Docker 和 Docker Compose。
2. 下载 Ark-push，进入目录，执行：`docker compose up -d`
3. 浏览器打开 http://你的NAS地址:5866 ，默认账号 admin / admin，登录后马上修改密码。
4. 在「设置 → 连接」填 LitePan 地址、账号、密码，保存。
5. 在「设置 → 索引与扫描」添加网盘目录和演员目录，点一次「增量扫描」或「重建索引」。
6. 如果 LitePan 是自签 HTTPS，在环境变量里加 `LITEPAN_INSECURE=on`。

【脚本连接后端】

1. 点页面右上角「JAV匹配设置」。
2. 打开「Ark」页，填后端地址（例如 http://192.168.1.10:5866 ）、账号、密码。
3. 保存后，磁链旁会出现「Ark离线」，详情页会出现「Ark 手动推送」。
4. 点按钮，选保存位置，再点推送即可。

【常用命令】

- 看日志：`docker compose logs -f`
- 更新：`docker compose pull && docker compose up -d`
- 健康检查：`docker compose exec ark-push ark-push doctor`
- 数据都在 `./data/state`，备份这个目录即可。

【说明】

- 只做 NAS 匹配和播放，不需要 Ark 后端；要用 Ark 离线推送才需要部署。
- 后端和油猴脚本要能访问同一个 LitePan。
- 详细安装、环境变量、备份和排错请看 GitHub 的 INSTALL.md。

后端安装地址：https://github.com/Ouyangyouzi/Ark-push
