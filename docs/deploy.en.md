# Deployment and Mounting

English | [中文](deploy.md)

This page explains how to deploy `dsh-github-reviewer` into a DeepSeek Harness instance. See [Configuration](./config.en.md) for the config reference and [Architecture](./architecture.en.md) for how it works.

## Deployment requirements

Use a Web or Desktop profile on DSH `0.3.0-rc.5`. Use DSH's own copy of its core packages; do not install another copy into the profile. A custom composition must supply `agents`, `sessions`, `agentDefaultModel`, and `storageDomain`, or the reviewer entry will remain pending. The reviewer stores one cursor record per account in the `dsh_github_reviewer` domain. `sessionPersistence` enables cross-restart PR conversations, and `workspaceRegistry` groups those sessions.

You can open the sidebar without a GitHub credential, an MCP server, or a model request. For automatic reviews, configure a model in DSH; an empty `review.models` uses the deployment default. The example below uses the web profile; use the corresponding active profile for Desktop.

**1. Install the GitHub MCP server** (the official Go server; its tool names match the guard):

```sh
# Linux x86_64; substitute the asset name for other architectures
curl -sL https://github.com/github/github-mcp-server/releases/latest/download/github-mcp-server_Linux_x86_64.tar.gz \
  | tar -xz -C ~/.local/bin github-mcp-server
github-mcp-server --version
```

A container works too (`ghcr.io/github/github-mcp-server`); see the commented `mcp` block below.

**2. Install the plugin into the profile**:

Run `npm ci && npm run build && npm pack` in the branch checkout, then use **Plugins → Add plugin** to install and enable the absolute path to the resulting `.tgz`. This installs the branch rather than the published release. Do not run a package manager in the profile directory.

The profile's `pnpm-workspace.yaml` sets `autoInstallPeers: false`, so pnpm installs only the plugin plus its real dependencies (`@modelcontextprotocol/sdk`, `zod`); every `@deepseek-ai/*` peer resolves from the harness installation, keeping a single copy of each package in the process (see the peer-dependency note above).

**3. Configure the plugin in `$DSH_HOME/profiles/web/cordis.patch.yml`**.

Enabling the bundle registers the default `github-reviewer` entry with `uiSettings: true`. Configure that entry by id in your active profile, without another insert. A fresh installation can show the panel before credentials and MCP are configured. Leave `repositories` empty to avoid polling:

```yaml
- id: github-reviewer
  config:
    name: personal
    # Either the GitHub App triple (appId/installationId/privateKeyPath)
    # or a personal access token. Avoid a literal token in this file —
    # read it from the environment with a !!js expression instead:
    personalAccessToken: !!js "process.env.GITHUB_PAT ?? ''"
    repositories:
      - 'owner/repo'
    mcp:
      command: 'github-mcp-server'
      args: ['stdio', '--tools=pull_request_read,get_file_contents,pull_request_review_write,add_comment_to_pending_review']
      # Container variant (-e takes the variable name only; the plugin
      # injects the value into the process env and docker forwards it):
      # command: 'docker'
      # args: ['run', '-i', '--rm', '-e', 'GITHUB_PERSONAL_ACCESS_TOKEN', '-e', 'GITHUB_HOST',
      #        'ghcr.io/github/github-mcp-server', 'stdio',
      #        '--tools=pull_request_read,get_file_contents,pull_request_review_write,add_comment_to_pending_review']
```

Multiple accounts = another instance with the same `name` inside the same `- insert:` list (different `id`), each running its own poll loop. Because `uiSettings` defaults to `true`, added accounts must explicitly set `uiSettings: false`; only the default instance may own the fixed Web settings namespace.

The sidebar opens **GitHub Reviewer** on **Review sessions**. Switch to **Settings** to choose repositories accessible to the PAT or current App installation. Manual input and saving remain available if the catalog request fails. Saving asynchronously restarts only the reviewer, never DSH.

**4. Create a PAT** (PAT mode): GitHub → Settings → Developer settings → Personal access tokens → Fine-grained tokens, scoped to the target repository only, with permissions: Contents: Read, Pull requests: Read & Write, Issues: Read & Write, Checks: Read (Metadata is implicit).

**5. Verify**: Open **GitHub Reviewer → Settings** in the left sidebar of the existing WebUI and check the worker state. To test only the UI, leave the repositories list empty. Add a test repository only when you're ready for the worker to post reviews there. Restart the existing instance only if the plugin manager requests it.

By default the plugin does not register a `GithubReviewer` workspace. New PR sessions use DSH's `side` classification and retain their working directory and history. Open them from **GitHub Reviewer → Review sessions**, not the ordinary sidebar or its search. This is not an access restriction. Set `showInWorkspace: true` on the Host account to opt in to the old grouping for new sessions. Existing workspaces and sessions are not removed, archived, or reclassified.
