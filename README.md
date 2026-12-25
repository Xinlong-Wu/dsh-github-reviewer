# dsh-github-reviewer

[English](README.en.md) | 中文

[![npm version](https://img.shields.io/npm/v/dsh-github-reviewer)](https://www.npmjs.com/package/dsh-github-reviewer)
[![CI](https://github.com/Xinlong-Wu/dsh-github-reviewer/actions/workflows/ci.yml/badge.svg)](https://github.com/Xinlong-Wu/dsh-github-reviewer/actions/workflows/ci.yml)
[![license](https://img.shields.io/npm/l/dsh-github-reviewer)](https://github.com/Xinlong-Wu/dsh-github-reviewer/blob/main/LICENSE)
[![node](https://img.shields.io/node/v/dsh-github-reviewer)](https://nodejs.org)

一个 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 插件：轮询配置的 GitHub 仓库中开放的 pull request，并自动发布 `COMMENT` 评审。它是 [LingoBridge](https://github.com/Xinlong-Wu/LingoBridge) 内置 GitHub reviewer 的 TypeScript 移植，并且每次评审和 `/bot` 对话都通过 **harness agent 主循环**驱动：每个 PR 一个常驻 Agent、每个 PR 一条会话日志，通过 harness 的 session-persistence 机制持久化。安装后，WebUI 左侧会出现 **GitHub 评审器**入口，主面板复用同一份配置表单；认证或 MCP 尚未配置完整时，入口仍可见，但 reviewer runtime 会暂停而不会悄悄发起轮询。

## 功能特性

- 轮询配置的仓库中的开放 PR；跳过 draft PR。
- 以 GitHub App 身份认证：签名 RS256 应用 JWT，换取短期安装访问令牌（临近过期前缓存复用）；也可用个人访问令牌（PAT）模式。
- PR 首次出现或 `head.sha` 变化时触发评审；未变化的 PR 记录在存储域的每账户游标记录中，不会重复评审。
- 评审 Agent 可以在没有新问题时跳过本次 SHA，或暂停整个 PR 的自动评审；有权限用户发送 `/review` 会清除暂停并强制检查最新提交。
- 评审前会读取 PR 的普通评论、历史 Review 和代码讨论线程，使用 `isResolved` / `isOutdated` 避免重复问题；有新证据时优先回复原线程。
- 只从基础仓库的 `.github/review_instructions.md` 读取可信评审指令（先按 base 分支，再按 base SHA）；仓库文件缺失时优先使用配置的 `defaultInstructions`，留空则使用内置评审指令，因此仍会自动评审并发布评论。历史 `missing_instructions` 游标会在下次轮询迁移。
- **每个 PR 一个 harness Agent 与会话。** 同一 PR 的评审和 `/bot` 对话在同一个会话中进行，主循环会重放该 PR 的完整对话历史——模型记得之前的发现和讨论。挂载了持久化 provider 时，会话跨重启保留，评审器恢复既有会话而非新建。
- 评审走真实 agent 主循环：评审系统提示以 `complete` 系统提示段注册在 PR agent 上，被守卫的 GitHub 工具以作用域工具形式注册——主循环的日志、检查点、压缩全部生效。
- 每个回合启动一个全新的 `github-mcp-server`（stdio），注入安装令牌为 `GITHUB_PERSONAL_ACCESS_TOKEN`，配置的 web URL 为 `GITHUB_HOST`；工具 schema 每进程发现一次并缓存。
- 守卫每一次工具调用：调用必须指向当前 PR，读取被限制在允许的方法和 ref，写入被限制在 `create` → 行内评论 → `submit_pending(event=COMMENT)` 的 pending-review 工作流。
- 处理已处理 PR 上的评论命令：`/review` 触发重新评审，`/bot <消息>` 继续 PR 对话并把回复发回对应的 issue 线程或 review 线程。
- 评审中断可续跑：`reviewing` 游标状态在重启后重新触发评审，从持久化会话恢复剩余工作。
- 左侧栏的「GitHub 评审器」提供「评审会话」和「设置」两个标签。保存仓库、模型或评审限制时，只更新评审器；GitHub 凭据、URL 和 MCP 进程配置仍由部署者管理。
- 在把不可信 PR 标题/正文放入提示词前做清洗（HTML 注释/隐藏属性、不可见/控制字符、markdown 图片 alt 文本、markdown 链接标题、类 GitHub 令牌字符串）。

## 在 DSH 中打开这个分支的插件

```sh
npm ci
npm run build
npm pack
```

1. 在 DSH **插件 → 添加插件 → 安装第三方插件** 中输入刚生成的 `.tgz` 的绝对路径，安装并启用。使用本地包而非 npm 包名，才能验证这个分支。适配版本为 DSH `0.3.0-rc.5`。
2. 点击左侧 **GitHub 评审器**。默认按最近更新时间列出可见的评审会话，点击未归档的 PR 即可打开原会话。切换到 **设置** 可查看后台状态、配置仓库、轮询频率和模型优先级。打开面板本身不会触发评审。
3. 要实际运行评审，请按[部署说明](docs/deploy.md)为 `github-reviewer` 实例配置 GitHub 凭据和 MCP server，然后添加需要监控的仓库。仓库列表为空时不轮询；有开放 PR 时，后台可能调用模型并以配置的 GitHub 身份发布 `COMMENT`。

## 文档

| 主题 | 中文 | English |
|---|---|---|
| 部署与挂载：要求、profile patch 语法、MCP server、验证 | [docs/deploy.md](docs/deploy.md) | [docs/deploy.en.md](docs/deploy.en.md) |
| 配置参考：字段表、环境变量注入、`!!js` 表达式 | [docs/config.md](docs/config.md) | [docs/config.en.md](docs/config.en.md) |
| 工作原理：轮询/游标、评审流程、工具守卫、信任模型 | [docs/architecture.md](docs/architecture.md) | [docs/architecture.en.md](docs/architecture.en.md) |
| 开发与已知限制 | [docs/development.md](docs/development.md) | [docs/development.en.md](docs/development.en.md) |

带注释的最小组合示例见 [cordis.yml.example](./cordis.yml.example)。

## License

[Apache-2.0](LICENSE)
