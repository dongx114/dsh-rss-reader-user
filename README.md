# dsh-rss-reader-user

DSH Web 的 RSS 阅读器用户版。打开侧栏的 **RSS** 就能阅读、搜索、翻译文章，也可以在 Information 查看评论、发表评论和发布图文。

## 安装

需要已经能运行 `dsh` 命令的 DeepSeek Harness。下载 [最新安装包](https://github.com/dongx114/dsh-rss-reader-user/releases/latest)，选择文件名以 `.tgz` 结尾的附件。保留压缩包，在终端执行下面的命令，把路径换成安装包的绝对路径。

```powershell
dsh plugin --profile web add "file:C:/Downloads/dsh-rss-reader-user-0.1.0.tgz"
```

安装完成后重新启动 DSH Web，在侧栏选择 **RSS**。如果菜单中已有另一个 RSS 阅读器，建议只启用一个，避免出现两个同名入口。

## 第一次使用

首次启动会自动添加 [15 个订阅源](lib/defaults.js)。启动时刷新一次，运行期间每 30 分钟刷新一次。选中某个源后点击右上角的「刷新」可立即更新该源。移除的订阅不会在重启时被重新添加。

| 分类 | 预置订阅 |
| --- | --- |
| 新闻与杂志 | The Atlantic、The New Yorker（Everything）、BBC News、The Guardian |
| 科技与 AI | WIRED、MIT Technology Review、AI情报局、AIHOT 日报 |
| 艺术与书法 | Colossal、Hyperallergic、Juliet Art Magazine、书法 – 书格、书法欣赏 |
| 英语学习 | 英语考试题 |
| 社区图文 | Information |

在 **设置 → RSS 阅读器** 中可以增删订阅、编辑注释、调整文章保留上限、字号、宽度和行距，以及选择翻译模型和输出上限。翻译使用你在 DSH 中配置的模型，所选文章会发送给该模型服务，可能产生费用。

阅读文章时，右下角的下箭头可跳到评论区或文末。点开图片后按住 Ctrl 并滚动鼠标滚轮，或按 Ctrl 加加号或减号来缩放。

## Information

选择 **Information** 后，插件自动读取 [站点入口的 README](https://github.com/dongx114/Information/blob/main/README.md)，检查当前网址并同步文章。列表可见时每分钟检查一次。点击「获取网站」可以立即重新检查，无需复制临时链接或登录 GitHub。

- **网站已开启** 时，点击状态文字可打开网站。点击「发布图文」可提交文字和图片，在文章末尾可以阅读和发表评论。提交的内容会发送到该公开网站，请勿填写隐私信息。
- **网站未开启** 时，可阅读已经缓存的正文。尚未缓存的文章、在线图片、投稿和评论需要网站恢复后才能使用。
- 无法访问 GitHub、地址失效或站点连接失败时会单独提示，并保留上次成功加载的列表。

如果误删了 Information，在订阅设置里添加 `https://github.com/dongx114/Information` 即可恢复。用户版只连接公开站点，不提供服务启停、文章管理或评论管理功能。

## 数据与开发

用户版将订阅与缓存单独保存在 `$DSH_HOME/rss-reader-user/feeds.json`，默认位于 `~/.dsh/rss-reader-user/`。安装包仅内置公开订阅配置，不带个人模型配置、密钥、历史文章、评论或本地试卷档案。各源可获取的历史范围与正文完整度取决于原站和网络。

使用支持相应 DSH 版本的 Node.js，在项目目录执行 `npm install`、`npm test`，用 `npm pack` 生成安装包。Web 服务集成测试需要可解析的 DSH WebServer 模块。

基于 [FYKANG/dsh-rss-reader](https://github.com/FYKANG/dsh-rss-reader) 修改，沿用 [MIT 许可证](LICENSE)。
