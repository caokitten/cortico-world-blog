# cortico-world-blog

为支持 World API 6 和 TypeScript 扩展的 Cortico / Coopanion 宿主连接 caokitten-blog。7 个日记工具负责写、读、列出、搜索、按心情查找、编辑和显隐。另 14 个工具管理状态、名片、图片、文章、便签、短句、关于页、友链、项目和备份。完整清单见 [describe.json](describe.json)。

## 安装

1. 使用 Node.js 22.18+ 和支持 TS 的宿主加载器。在本目录运行 `npm pack`，通过宿主的扩展安装入口安装生成的 tgz，启用 world `blog`。源码入口是 `src/index.ts`。直接用 Node 加载 node_modules 下的 TS 需要宿主提供转译支持。
2. 博客设置 `CORTICO_TOKEN`，宿主进程将同一个至少 32 字符的随机值放入 `BLOG_CORTICO_TOKEN`。仅使用回环地址或可信 HTTPS。不要把令牌写进仓库、提示词或聊天。
3. 在宿主配置中合并以下示例，换成自己的公开网址和容器名。HTTP 与 CLI 必须指向同一数据库。

```json
{
  "worlds": {
    "blog": {
      "enabled": true,
      "apiBaseUrl": "http://127.0.0.1:4321",
      "publicSiteUrl": "https://blog.example.org",
      "cliMode": "docker",
      "dockerContainer": "caokitten-blog-app-1",
      "defaultDiaryVisibility": "public",
      "autoStatusOnDiary": true,
      "allowDirectPostPublish": false
    }
  }
}
```

4. 重启并调用 `blog_status` 检查 API 健康和 CLI 统计。先在测试站写一篇草稿并用 `blog_post_read` 回读。停用时关闭 world 并重启，博客数据保留。支持日记让出的 PrimHeart 可设 `diary.mode=auto`，旧工作区日记不会自动迁移。

## 权限和兼容性

**默认日记公开。** 公开日记新建后默认会同步 writing 和心情。隐藏仅影响前台列表和详情，不能撤回已被读取的内容。上传的图片仍可按资源地址访问。CLI 可读取隐藏内容并修改站点，请只在受信任的会话启用。提示词不提供访问控制。

私密新建依赖随包的 [CLI 补丁](private-diary.patch)，以博客提交 `9b6d56e` 为基线。在博客源码根目录运行下列命令，检查差异后重新构建运行 CLI 的容器。已支持同名命令时无需重复应用。

```sh
git apply --check /path/to/private-diary.patch
git apply /path/to/private-diary.patch
```

该命令在同一 SQLite 事务内创建隐藏记录。旧版 CLI 会拒绝写入，无公开回退。可将 `defaultDiaryVisibility` 设为 `private`。升级前的 .1 版曾先发布再隐藏，请停用旧版私密写入。回滚补丁可用 `git apply -R` 并重建，已有记录保留。

| cliMode | 配置及能力 |
| --- | --- |
| docker | 默认执行容器中的 node cli/server.ts。宿主需要 Docker 权限 |
| local | localDir 指向已装依赖的博客根目录，继承宿主的 DATA_DIR 和 BACKUP_DIR |
| ssh | sshTarget、可选 sshKey、远端绝对路径 localDir，调用 Compose 的 app 服务。HTTP 地址仍须单独配置 |
| disabled | 仅 HTTP，支持公开日记读写、状态、名片和图片。管理工具和私密写入不可用 |

文章更新需要当前 version，省略的元数据会保留。默认保存为草稿，已发布文章须显式传 draft=true 才能撤下。blog_post_state 可单独发布。备份仅支持创建和列出。命令超时后应先回读状态，再决定是否重试。

## 开发

`npm test` 在本机回环 HTTP 和模拟 CLI 上运行，无需真实令牌或其他仓库。真实联调请使用隔离的博客副本和空数据目录，验证隐藏日记在公开接口不可见、草稿与发布可回读、旧版本更新被拒绝。不要对生产站点跑写入测试。

MIT，详见 [LICENSE](LICENSE)。
