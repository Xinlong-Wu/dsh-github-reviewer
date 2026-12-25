# 配置参考

[English](config.en.md) | 中文

安装 bundle 后，在下一次启动前，于 profile 的 `cordis.patch.yml` 中按 `id` 补齐默认 `github-reviewer` 行的运行配置（见[部署与挂载](./deploy.md)）。该行默认启用，且 `uiSettings` 默认为 `true`。**每个账户一个插件实例**（扁平配置、多实例模式）；额外账户仍用 `- insert:` 添加。以下是默认实例的完整配置字段：

```yaml
- id: github-reviewer
  config:
    name: org                             # 账户标签：日志与游标记录键
    appId: '123456'
    installationId: '987654'
    privateKeyPath: '/etc/dsh/github-app.pem'
    # 或者用个人访问令牌代替上面三个 App 字段（两者互斥）：
    # personalAccessToken: 'github_pat_...'
    baseUrl: 'https://api.github.com'      # 可选
    webUrl: 'https://github.com'           # 可选
    pollIntervalMs: 120000                 # 可选，默认 2 分钟
    repositories:
      - 'owner/repo'
    review:                                # 全部可选
      maxToolCalls: 30
      toolTimeoutMs: 30000
      toolResultLimit: 60000
      timeoutMs: 900000
      defaultInstructions: |
        Review this pull request for correctness, regressions, security issues,
        and missing tests. Leave concise inline comments where useful.
    mcp:
      command: 'github-mcp-server'
      args:
        - 'stdio'
        - '--tools=pull_request_read,get_file_contents,pull_request_review_write,add_comment_to_pending_review'
      env: {}                              # 可选；GitHub 令牌自动注入
      cwd: ''                              # 可选
```

多账户 = 再挂一行相同 `name` 的插件实例，各自独立轮询。默认实例无需显式配置即启用 Web 设置卡片，因为 `uiSettings` 默认为 `true`；额外账户继续由 composition 管理，并必须显式设置 `uiSettings: false`。

点击左侧 **GitHub 评审器 → 设置** 可编辑 `repositories`、`pollIntervalMs` 与 `review.*`。工作目录和工作区标题由 Host 配置管理，保存表单时不会覆盖它们。聚焦仓库输入框时，Host 使用当前凭据读取仓库目录，PAT 对应 `/user/repos`，GitHub App 对应 `/installation/repositories`。目录加载失败时仍能手动输入 `owner/repo`。模型从 DSH 的模型目录中选择，按从上到下的顺序尝试；可拖动手柄，也可用上、下方向键调整顺序。

只有点击「保存」才通过 DSH 配置服务写入当前条目的覆盖值。清除覆盖后恢复继承值；并发写入冲突会保留草稿，不会静默覆盖别人的修改。认证、GitHub URL 和 MCP 配置仍由部署者管理。保存无需重启 DSH；后台评审器是否已采用新配置请以面板状态为准。

## 配置参考

| 字段 | 默认值 | 说明 |
|---|---|---|
| `name` | `default` | 账户标签，用于日志与游标记录键 |
| `uiSettings` | `true` | 为主实例提供 WebUI 状态和仓库目录；额外账户请设置为 `false`，不参与主面板 |
| `appId` | — | GitHub App ID（App 模式必填） |
| `installationId` | — | 用于生成安装令牌的 GitHub App 安装 ID（App 模式必填） |
| `privateKeyPath` | — | 用于签名 GitHub App JWT 的本地 PEM 私钥路径（App 模式必填） |
| `personalAccessToken` | — | 个人访问令牌（classic `ghp_` 或 fine-grained `github_pat_`）；设置后与 App 三件套互斥，无需再填 App 字段 |
| `baseUrl` | `https://api.github.com` | GitHub REST API 基础 URL |
| `webUrl` | `https://github.com` | GitHub web URL 及 MCP 的 `GITHUB_HOST` 值 |
| `pollIntervalMs` | `120000` | PR 轮询间隔 |
| `repositories` | `[]` | `owner/repo` 形式的仓库白名单；允许为空，空列表表示 reviewer 保持运行但不轮询任何仓库 |
| `showInWorkspace` | `false` | 默认从「GitHub 评审器 → 评审会话」打开新会话，不在工作区或未分组中列出。设为 `true` 后为新会话恢复普通工作区分组。不会改写历史会话的分类。 |
| `workspaceDir` | `$DSH_HOME/github-reviewer/<name>` | 评审会话的工作目录，与是否注册工作区无关 |
| `workspaceTitle` | `GithubReviewer` | 仅在启用 `showInWorkspace` 时用于新注册的工作区 |
| `review.maxToolCalls` | `30` | 单次评审回合的工具调用预算；超限被守卫拒绝 |
| `review.toolTimeoutMs` | `30000` | 单次工具调用超时 |
| `review.toolResultLimit` | `60000` | 每次调用返回给模型的最大工具结果字符数 |
| `review.timeoutMs` | `900000` | 单回合总截止时间；超时后取消 agent |
| `review.defaultInstructions` | —（留空使用内置指令） | 基础仓库缺少 `.github/review_instructions.md` 时使用的自定义兜底指令；仓库文件优先，留空则使用内置评审指令 |
| `review.commandAuthorAssociations` | `['OWNER','MEMBER','COLLABORATOR']` | 允许触发 `/review`、`/bot` 命令的评论作者身份（GitHub `author_association` 值，大小写不敏感）；`['*']` 允许所有人，空数组禁止所有人 |
| `review.models` | `[]`（用部署默认模型） | 评审模型的候选列表 `[{provider, model}]`。**判断发生在首次创建 PR 会话时**（不在插件挂载时报错）：取第一个「provider 已注册且模型在该 provider 目录中」的候选；全部不可用时本次评审终止、游标记录失败（退避后重试）。「可用」= 目录判定（`llm.listModels`），不做真实连接探测。留空则用部署的 `agentDefaultModel` |
| `mcp.command` | — | 启动每回合 GitHub MCP server 的命令（必填） |
| `mcp.args` | — | server 参数；请显式包含 `--tools=...`（强烈建议；守卫会过滤未列出的工具） |
| `mcp.env` | `{}` | 额外的 MCP server 环境变量；GitHub 令牌自动注入 |
| `mcp.cwd` | — | server 的可选工作目录 |

## MCP server 环境变量自动注入

插件在启动**每个回合**的 MCP server 时自动注入两个环境变量——**不需要、也不应该**在 `mcp.args` 或 `mcp.env` 里自己传：

| 变量 | 值 | 说明 |
|---|---|---|
| `GITHUB_PERSONAL_ACCESS_TOKEN` | 当前回合生效的令牌：PAT 模式为 `personalAccessToken`；App 模式为每回合现铸造的安装令牌 | 在 `mcp.env` 合并之后写入，覆盖同名条目 |
| `GITHUB_HOST` | `webUrl`（默认 `https://github.com`） | 同上 |

- **二进制方式**：server 进程直接拿到这两个变量，无需任何配置。
- **容器方式（docker）**：用 `-e GITHUB_PERSONAL_ACCESS_TOKEN`、`-e GITHUB_HOST`（**只写变量名**），让 docker 从进程环境继承——不要用 `-e NAME=值` 硬编码：token 会进入 docker 命令行（`ps` / `docker inspect` 可见），而且 App 模式的安装令牌是运行时铸造的，配置加载时根本不存在。
- 想改 `GITHUB_HOST` 默认值，配置 `webUrl` 即可，不必在 args 里传。

## 在配置文件里写 JS 表达式（`!!js`）

patch 文件（`cordis.patch.yml`、`--patch` 覆盖层、bundle）里的配置值支持 YAML `!!js` 标签，在**启动加载时**同步求值，可用于任意字段（包括 `disabled`）：

```yaml
- id: github-reviewer
  # Loader 字段与 config 对齐到各自层级；例如按平台禁用：
  disabled: !!js "process.platform === 'win32'"
  config:
    # 从环境变量读，避免把令牌明文写进文件：
    personalAccessToken: !!js process.env.GITHUB_PAT
    # 带默认值回退；含操作符的表达式整体加引号：
    # personalAccessToken: !!js "process.env.GITHUB_PAT ?? ''"
    # 数值转换同样保留在表达式中：
    # pollIntervalMs: !!js "process.env.DSH_GHR_POLL_MS ? Number(process.env.DSH_GHR_POLL_MS) : 120000"
    # 路径拼到 $DSH_HOME（默认 ~/.dsh）下：
    # privateKeyPath: !!js "dshHomePath('secrets', 'github-app.pem')"
```

- **求值作用域**：表达式在 loader 上下文中以 `with(ctx)` 求值——可直接用 `process`（`process.env.X`、`process.cwd()`、`process.platform` 等）和 `dshHomePath(...segments)`（把片段拼到 `$DSH_HOME` 下）；`??`、三元、模板字符串等 JS 语法都可用。
- **引号规则**：简单标量不用引号（`!!js process.env.X`）；**含空格/操作符/引号的表达式要整体包一层引号**（`!!js "a ?? b"`）。
- **时机与信任**：求值发生在每次启动的配置树加载阶段（同步、一次，不是热更新）；按 `eval` 语义执行，只放可信表达式。

配置错误会在加载时响亮失败：缺少凭证、无效的仓库名、无法读取的私钥、缺少 MCP command/args 都会在激活时报错，而不是静默跳过评审。
