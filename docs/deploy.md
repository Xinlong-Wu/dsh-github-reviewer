# 部署与挂载

[English](deploy.en.md) | 中文

本文说明如何把 `dsh-github-reviewer` 部署到 DeepSeek Harness。配置字段参考见[配置参考](./config.md)，工作原理见[工作原理](./architecture.md)。

## 部署要求

使用 DSH `0.3.0-rc.5` 的 Web 或 Desktop profile。标准 profile 提供左侧导航和设置服务；不要把另一份 DSH 核心包手动装入 profile。自定义组合必须提供 `agents`、`sessions`、`agentDefaultModel` 和 `storageDomain`；否则 reviewer 条目会处于等待状态。游标使用 `dsh_github_reviewer` 存储域，每账户一条记录。`sessionPersistence` 用于跨重启恢复 PR 会话，`workspaceRegistry` 用于归集这些会话。

仅查看面板不需要 GitHub 凭据、MCP server 或运行模型。要启动自动评审，先在 DSH 配好模型；`review.models` 为空时使用部署的默认模型。下面以 web profile 为例，Desktop 用户请使用当前 desktop profile 的对应配置。

**1. 安装 GitHub MCP server**（官方 Go 版，工具名与守卫匹配）：

```sh
# Linux x86_64；其他架构替换资产名
curl -sL https://github.com/github/github-mcp-server/releases/latest/download/github-mcp-server_Linux_x86_64.tar.gz \
  | tar -xz -C ~/.local/bin github-mcp-server
github-mcp-server --version
```

也可以用容器运行（`ghcr.io/github/github-mcp-server`），此时 `mcp.command` 用 `docker`，见下文注释。

**2. 把插件装进 profile**：

在分支工作目录中运行 `npm ci && npm run build && npm pack`，然后在 **插件 → 添加插件** 中输入生成的 `.tgz` 的绝对路径并启用。这样安装的是本分支，而不是注册表中的旧版本。无需在 profile 目录内运行包管理器。

profile 的 `pnpm-workspace.yaml` 里 `autoInstallPeers: false`，pnpm 只会安装插件本身及其真实依赖（`@modelcontextprotocol/sdk`、`zod`）；所有 `@deepseek-ai/*` peer 都从 harness 安装目录解析，进程内每个包只有一份，不会出现副本崩溃（见上文 peer 依赖说明）。

**3. 在 `$DSH_HOME/profiles/web/cordis.patch.yml` 里配置插件**。

bundle 启用后会注册 `id: github-reviewer` 的默认实例，`uiSettings` 默认为 `true`。在实际运行的 profile 中按 id 补齐认证和 MCP 配置即可，无需再次 `insert`。未配置凭据时面板仍可打开；`repositories` 为空时不会轮询：

```yaml
- id: github-reviewer
  config:
    name: personal
    # 二选一：GitHub App 三件套（appId/installationId/privateKeyPath）
    # 或个人访问令牌。避免在文件里写明文令牌，可用 !!js 表达式从环境变量读取：
    personalAccessToken: !!js "process.env.GITHUB_PAT ?? ''"
    repositories:
      - 'owner/repo'
    mcp:
      command: 'github-mcp-server'
      args: ['stdio', '--tools=pull_request_read,get_file_contents,pull_request_review_write,add_comment_to_pending_review']
      # 容器方案则为（-e 只写变量名，值由插件自动注入进程环境，docker 再透传给容器）：
      # command: 'docker'
      # args: ['run', '-i', '--rm', '-e', 'GITHUB_PERSONAL_ACCESS_TOKEN', '-e', 'GITHUB_HOST',
      #        'ghcr.io/github/github-mcp-server', 'stdio',
      #        '--tools=pull_request_read,get_file_contents,pull_request_review_write,add_comment_to_pending_review']
```

多账户 = 在同一个 `- insert:` 列表里再放一行相同 `name` 的实例（id 不同），各自独立轮询。`uiSettings` 默认为 `true`，因此新增账户必须显式设置 `uiSettings: false`；只有默认实例拥有固定的 Web 设置命名空间。

左侧 **GitHub 评审器** 默认显示「评审会话」。切换到「设置」后，仓库字段会列出 PAT 或当前 App 安装可访问的仓库，也可手动输入；目录请求失败时仍可保存。保存后只会异步重启评审器，不会重启 DSH。

当前 WebUI 还会向左侧导航注册 **GitHub 评审器** 主面板。这个入口是全局面板（不是 Session 的 rightbar tab），因此与“代码评审”一样通过 `sidebar.panellist` 选择，再由 `main` keyed slot 渲染。认证、MCP 命令或 URL 缺失时，Host 不再让整条插件 fiber 失败；面板显示未配置状态，runtime 等待部署配置。

**4. 创建 PAT**（PAT 模式）：GitHub → Settings → Developer settings → Personal access tokens → Fine-grained tokens，仅授权目标仓库，权限：Contents: Read、Pull requests: Read & Write、Issues: Read & Write、Checks: Read（Metadata 自动附带）。

**5. 验证**：在当前 WebUI 的左侧打开 **GitHub 评审器 → 设置**，查看后台状态。只想检查界面时请保持仓库列表为空。准备好让机器人在某个仓库发言后，再加入该仓库并保存；测试时应使用专用仓库。如果插件管理器明确提示需要重启，请重启原实例，不要另开一个 `dsh web`。

默认不注册 `GithubReviewer` 工作区。新 PR 会话使用 DSH 的 `side` 分类，保留独立工作目录和会话历史，从 **GitHub 评审器 → 评审会话** 打开，不列入普通侧栏或侧栏搜索。这不是权限隔离。若希望恢复旧的工作区分组，可在 Host 账户配置中设 `showInWorkspace: true`。已有工作区和历史会话不会被删除、归档或改写分类。
