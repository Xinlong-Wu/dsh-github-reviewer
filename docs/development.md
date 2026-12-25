# 开发与已知限制

[English](development.en.md) | 中文

## 开发

```sh
npm install
npm run typecheck
npm test
npm run coverage
npm run build
```

`typecheck` 与 `build` 会先运行 `scripts/generate-typert.mjs`，在临时合成 workspace 中为 Host Remote 生成 `lib/typert.host.*` 和 `lib/typert.remote-client.*`；不要手动编辑这些产物。

当前分支以 DSH `0.3.0-rc.5` 的公开 Client/Host 合约为基线。Client 通过 `ConfigForm` 读取 `github-reviewer` entry，注册 `sidebar.panellist` + `main` 两个 slot；不要恢复旧的 `settings.plugin.item`、`settingsScope` 或 `installSettingsSection` API。

集成测试使用脚本化模型和内存中的 GitHub 工具响应执行评审回合。测试无需真实的令牌，也不会发布 GitHub 评论。

## 已知限制与待办

- 游标存在 harness 存储域中；当后端是单机 JSON 文件时，两台主机跑同一账户仍会重复轮询。PR 会话经 harness 持久化，但评审*触发*状态没有（LingoBridge 把两者都放在其账户 store 中）。
- 插件要求完整的 agent-loop 部署（`agents` + `sessions`）；在没有它们的裸组合里不再激活。没有 `sessionPersistence` provider 时，PR 会话跨重启只是内存态。
- PR 会话与交互式会话共用会话存储；在那里可见、可回放，但除了会话 id 之外没有标记它们是评审器会话。
- GitHub API 限流会以错误形式呈现，下一轮询继续；除轮询间隔外没有退避。
- 评论轮询以游标时间戳作为 `since` 边界，因此在下一次轮询前被删除的评论不会被看到。
