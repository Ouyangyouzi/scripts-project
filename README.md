# 脚本项目

欧阳宇宇的油猴（UserScript）脚本合集：**一个仓库管理全部脚本，推送到 GitHub 即自动同步到 GreasyFork——脚本代码和说明（附加信息）一起同步。**

> GitHub 仓库名只允许英文字母、数字、`-`、`.`、`_`，所以仓库叫 `scripts-project`；项目名就是「脚本项目」。

## 脚本列表

| 脚本 | GreasyFork | 源码 | 说明 |
| --- | --- | --- | --- |
| ARK视频下载器 | [612380](https://greasyfork.org/zh-CN/scripts/612380) | [ark-video-downloader.user.js](scripts/ark-video-downloader/ark-video-downloader.user.js) | [README](scripts/ark-video-downloader/README.md) |
| JAV 媒体匹配助手 | [607111](https://greasyfork.org/zh-CN/scripts/607111) | [jav-media-matcher.user.js](scripts/jav-media-matcher/jav-media-matcher.user.js) | [README](scripts/jav-media-matcher/README.md) |
| JAV老司机-魔改pro | [605253](https://greasyfork.org/zh-CN/scripts/605253) | [jav-laosiji-pro.user.js](scripts/jav-laosiji-pro/jav-laosiji-pro.user.js) | [README](scripts/jav-laosiji-pro/README.md) |
| M3U8 超级下载器 Pro | [568496](https://greasyfork.org/zh-CN/scripts/568496) | [m3u8-downloader-pro.user.js](scripts/m3u8-downloader-pro/m3u8-downloader-pro.user.js) | [README](scripts/m3u8-downloader-pro/README.md) |

当前版本以各脚本文件头的 `@version` 和 [scripts.json](scripts.json) 为准。

## 目录结构

```
scripts.json                        脚本清单：slug / 名称 / GreasyFork ID / 源文件 / 说明文件
scripts/<slug>/<slug>.user.js       脚本源码（GreasyFork 同步源）
scripts/<slug>/README.md            脚本说明 = GreasyFork 的「附加信息」（Markdown，同步源）
tools/sync-local.ps1                本地一键同步：把「GitHub同步脚本目录」里的脚本/说明复制进来并推送
tools/validate.mjs                  校验清单与文件（GitHub Actions 每次 push 自动跑）
.github/workflows/validate.yml      GitHub Actions 校验 workflow
```

`<slug>` 用小写英文 + 连字符，例如 `m3u8-downloader-pro`。

## 同步是怎么实现的

1. 仓库 `main` 分支挂了一个 **GitHub Webhook → GreasyFork**（`https://api.greasyfork.org/zh-CN/users/1424712-.../webhook`，push 事件）。它是仓库级的，所有脚本共用。
2. GreasyFork 上每个脚本的「管理 → 源代码同步」里填了两条 raw 地址，同步方式都是「自动」：
   - 脚本：`https://raw.githubusercontent.com/Ouyangyouzi/scripts-project/main/scripts/<slug>/<slug>.user.js`
   - 附加信息：`https://raw.githubusercontent.com/Ouyangyouzi/scripts-project/main/scripts/<slug>/README.md`（格式 Markdown）
3. `git push` 后 GreasyFork 收到 Webhook，按「改动文件」匹配到对应脚本，立即拉取新内容：脚本代码发布新版本，README.md 直接更新为新的「附加信息」。
4. 就算 Webhook 没触发（比如 GreasyFork 那边暂时不可用），「自动」同步也会定期检查这两条地址作为兜底。
5. 仓库里的 GitHub Actions 会对每次 push 做一次清单校验（文件在不在、脚本头有没有 `@name` / `@version` / `@description`）。

## 日常更新已有脚本

1. 编辑 `scripts/<slug>/<slug>.user.js`：
   - 改了代码就**把文件头的 `@version` 调大**（如 `6.8.9` → `6.8.10`），GreasyFork 才会把它当成新版本。
   - 文件头的 `@description` 跟着代码一起同步，不用另外维护。
2. 要改页面上的说明，就编辑 `scripts/<slug>/README.md`（就是 GreasyFork 页面里的「附加信息」）。只改说明时不需要动 `@version`。
3. 提交并推送：

   ```powershell
   git add -A
   git commit -m "M3U8 6.8.10"
   git push
   ```

如果习惯在 `C:\Users\34233\Documents\Claude\GitHub同步脚本目录` 里改脚本，改完跑一条命令即可：

```powershell
powershell -ExecutionPolicy Bypass -File tools\sync-local.ps1
```

它按 `scripts.json` 的对应关系复制：`<脚本名>.js` → `scripts/<slug>/<slug>.user.js`；同名说明 `<脚本名>.md`（有的话）→ `scripts/<slug>/README.md`；然后自动 `git add / commit / push`。

## 新增脚本（以后加脚本照这个来）

1. 新建目录 `scripts/<slug>/`，放入 `<slug>.user.js` 和 `README.md`（README 就是 GreasyFork 的附加信息，Markdown）。
2. 在 `scripts.json` 的 `scripts` 数组里加一条：

   ```json
   {
     "slug": "my-script",
     "name": "脚本的 @name",
     "greasyforkId": 123456,
     "localFile": "我的脚本.js",
     "script": "scripts/my-script/my-script.user.js",
     "readme": "scripts/my-script/README.md"
   }
   ```

3. 本地跑 `node tools/validate.mjs` 确认无误，然后提交推送。
4. 到 GreasyFork 该脚本的「管理 → 源代码同步」填：
   - 脚本同步地址：`https://raw.githubusercontent.com/Ouyangyouzi/scripts-project/main/scripts/<slug>/<slug>.user.js`
   - 同步方式：**自动**
   - 附加信息同步地址：`https://raw.githubusercontent.com/Ouyangyouzi/scripts-project/main/scripts/<slug>/README.md`，格式选 **Markdown**
   - 点「更新设置并立即同步」。
   - 如果是全新的脚本，也可以在 GreasyFork 用同一套地址「导入脚本」。
5. Webhook 不用再配：仓库级的一个 Webhook 覆盖仓库里所有脚本，新脚本配好同步地址后，以后推送就会自动更新。

## 说明

- GreasyFork 的 Webhook 如果推送里没有改到它认识的脚本文件，会返回 `No scripts found.`（响应记录在 GitHub 仓库 Settings → Webhooks → Recent Deliveries 里），属正常现象。
- 单个脚本页面 `https://greasyfork.org/zh-CN/scripts/<greasyforkId>`，安装链接以 GreasyFork 页面为准。
