import { afterEach, describe, expect, it, vi } from 'vitest'
import { generateKeyPairSync } from 'node:crypto'
import { access, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import SettingsForms from '@deepseek-ai/dsh-settings'
import * as plugin from '../src/index.ts'
import type { Config } from '../src/config.ts'

let dir = ''

afterEach(async () => {
  vi.unstubAllGlobals()
  if (dir !== '') await rm(dir, { recursive: true, force: true })
})

async function tempKeyPath(): Promise<string> {
  dir = await mkdtemp(join(tmpdir(), 'dsh-github-reviewer-smoke-'))
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const pemPath = join(dir, 'app.pem')
  await writeFile(pemPath, privateKey.export({ type: 'pkcs8', format: 'pem' }))
  return pemPath
}

function validConfig(keyPath: string, overrides: Record<string, unknown> = {}): Config {
  return {
    name: 'reviewer',
    appId: '123',
    installationId: '456',
    privateKeyPath: keyPath,
    personalAccessToken: '',
    baseUrl: 'https://api.github.com',
    webUrl: 'https://github.com',
    pollIntervalMs: 120000,
    repositories: ['owner/repo'],
    workspaceDir: join(dir, 'ws'), // under the temp dir, never the real $DSH_HOME
    mcp: { command: 'github-mcp-server', args: ['stdio'], env: {}, cwd: '' },
    ...overrides,
  }
}

/** Minimal agent registry and session store stand-ins for activation tests. */
function provideCoreServices(ctx: Context) {
  ctx.provide('agents', {
    create: vi.fn(),
    resume: vi.fn(),
  })
  ctx.provide('sessions', {
    list: () => [],
    flush: vi.fn(async () => true),
  })
  ctx.provide('agentDefaultModel', {
    currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-chat' }),
  })
  const records = new Map<string, unknown>()
  let opened = false
  const close = vi.fn(async () => { opened = false })
  const open = vi.fn(async () => {
    if (opened) throw new Error('already-open')
    opened = true
    return { table: () => ({ get: (key: string) => records.get(key), put: async (key: string, value: unknown) => { records.set(key, value) } }), close }
  })
  ctx.provide('storageDomain', { open })
  return { open, close }
}

describe('plugin wiring through a real Cordis context', () => {
  it('declares its name, injects agents/sessions/agentDefaultModel/storageDomain, and exports a Config schema', () => {
    expect(plugin.name).toBe('github-reviewer')
    expect(plugin.inject).toEqual(['agents', 'sessions', 'agentDefaultModel', 'storageDomain'])
    expect(plugin.Config).toBeDefined()
    expect(typeof plugin.apply).toBe('function')
  })

  it('activates with a valid account and disposes cleanly', async () => {
    const keyPath = await tempKeyPath()
    const fetchMock = vi.fn(async (url: string | URL | Request) => {
      if (String(url).includes('/access_tokens')) {
        return new Response(JSON.stringify({ token: 'tok', expires_at: '2099-01-01T00:00:00Z' }), { status: 201 })
      }
      return new Response('[]', { status: 200 })
    })
    vi.stubGlobal('fetch', fetchMock)
    const ctx = new Context()
    provideCoreServices(ctx)
    const fiber = await ctx.plugin(plugin, validConfig(keyPath))
    // Let the immediate poll tick settle against the stubbed API.
    await vi.waitFor(() => {
      expect(fetchMock.mock.calls.some(call => String(call[0]).includes('/pulls'))).toBe(true)
    })
    await fiber.dispose()
    expect(fiber.state).toBe(4) // FiberState.DISPOSED (const enum, not usable as a runtime value)
  })

  it('keeps the UI shell active while app credentials are incomplete', async () => {
    const keyPath = await tempKeyPath()
    const ctx = new Context()
    provideCoreServices(ctx)
    const fiber = await ctx.plugin(plugin, validConfig(keyPath, { appId: '' }))
    expect(fiber.state).toBe(2)
    expect(ctx.get('githubReviewerCatalog').status()).toEqual({ state: 'unconfigured', repositories: 0 })
    await fiber.dispose()
  })

  it('keeps the UI shell active for an invalid repository entry', async () => {
    const keyPath = await tempKeyPath()
    const ctx = new Context()
    provideCoreServices(ctx)
    const fiber = await ctx.plugin(plugin, validConfig(keyPath, { repositories: ['not-a-repo'] }))
    expect(fiber.state).toBe(2)
    expect(ctx.get('githubReviewerCatalog').status()).toEqual({ state: 'error', repositories: 0 })
    await fiber.dispose()
  })

  it('keeps the UI shell active when the private key file is missing', async () => {
    const ctx = new Context()
    provideCoreServices(ctx)
    const fiber = await ctx.plugin(plugin, validConfig('/nonexistent/key.pem'))
    expect(fiber.state).toBe(2)
    await vi.waitFor(() => expect(ctx.get('githubReviewerCatalog').status()).toEqual({ state: 'error', repositories: 0 }))
    await fiber.dispose()
  })

  it('stops a pending real runtime start before it can poll or leak the cursor lease', async () => {
    const ctx = new Context()
    const { open, close } = provideCoreServices(ctx)
    let finishOpening!: () => void
    const gate = new Promise<void>(resolve => { finishOpening = resolve })
    const initialOpen = open.getMockImplementation()!
    open.mockImplementationOnce(async () => {
      await gate
      return initialOpen()
    })
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    const fiber = await ctx.plugin(plugin, validConfig('', {
      appId: '', installationId: '', personalAccessToken: 'test-pat',
    }))
    await vi.waitFor(() => expect(open).toHaveBeenCalledOnce())
    expect(ctx.get('githubReviewerCatalog').status()).toEqual({ state: 'starting', repositories: 0 })
    const stopping = fiber.dispose()
    await vi.waitFor(() => expect(ctx.get('githubReviewerCatalog')).toBeUndefined())
    finishOpening()
    await stopping
    expect(close).toHaveBeenCalledOnce()
    expect(fetch).not.toHaveBeenCalled()
  })

  it('keeps the UI shell active when mcp.command is missing', async () => {
    const keyPath = await tempKeyPath()
    const ctx = new Context()
    provideCoreServices(ctx)
    const fiber = await ctx.plugin(plugin, validConfig(keyPath, { mcp: { command: '', args: [] } }))
    expect(fiber.state).toBe(2)
    await fiber.dispose()
  })

  it('activates an empty config so the sidebar can explain setup', async () => {
    const ctx = new Context()
    const { open } = provideCoreServices(ctx)
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    vi.useFakeTimers()
    try {
      const fiber = await ctx.plugin(plugin, {} as Config)
      await vi.advanceTimersByTimeAsync(360_000)
      expect(fiber.state).toBe(2)
      expect(ctx.get('githubReviewerCatalog').status()).toEqual({ state: 'unconfigured', repositories: 0 })
      await expect(ctx.get('githubReviewerCatalog').repositories()).rejects.toThrow('catalog is unavailable')
      expect(open).not.toHaveBeenCalled()
      expect(fetch).not.toHaveBeenCalled()
      expect(vi.getTimerCount()).toBe(0)
      await fiber.dispose()
    } finally { vi.useRealTimers() }
  })

  it('keeps the UI shell active on invalid base URLs', async () => {
    const keyPath = await tempKeyPath()
    const ctx = new Context()
    provideCoreServices(ctx)
    const fiber = await ctx.plugin(plugin, validConfig(keyPath, { baseUrl: '' }))
    expect(fiber.state).toBe(2)
    await fiber.dispose()
    const ctx2 = new Context()
    provideCoreServices(ctx2)
    const fiber2 = await ctx2.plugin(plugin, validConfig(keyPath, { baseUrl: 'ftp://example.com' }))
    expect(fiber2.state).toBe(2)
    await fiber2.dispose()
  })

  it('projects only live fields and applies Loader changes without replacing the form or leaking credentials', async () => {
    const ctx = new Context()
    const fetch = vi.fn(async (_url: string) => new Response('[]', { status: 200 }))
    vi.stubGlobal('fetch', fetch)
    const { open, close } = provideCoreServices(ctx)
    dir = await mkdtemp(join(tmpdir(), 'dsh-github-reviewer-loader-'))
    await ctx.plugin(Loader, { baseUrl: import.meta.url })
    ctx.loader.builtins.reviewer = plugin
    ctx.provide('profileContext', { home: dir })
    ctx.provide('configEditor', {
      configuration: () => Array.from(ctx.loader.entries(), entry => ({ entry, inherited: {}, override: entry.options.config })),
    })
    await ctx.plugin(SettingsForms)
    const id = 'github-reviewer'
    const config = { personalAccessToken: 'unit-test-secret', mcp: { command: 'server', args: ['stdio'], env: { PRIVATE: 'test-mcp-secret' } } }
    try {
      await ctx.loader.create({ id, name: 'cordis:reviewer', config })
      await ctx.loader.await()
      const remote = ctx.get('githubReviewerCatalog')
      const status = () => remote.status()
      await vi.waitFor(() => expect(status()).toEqual({ state: 'idle', repositories: 0 }))
      expect(fetch).not.toHaveBeenCalled()
      const entry = ctx.loader.resolve(id)
      const owner = entry.fiber?.effectiveConfig
      const [descriptor] = ctx.settings.describe({ redactSecrets: true })
      expect(descriptor).toMatchObject({ ns: id, autoGenerate: false, value: {
        workspaceDir: '', workspaceTitle: 'GithubReviewer', pollIntervalMs: 120_000, repositories: [],
        review: {
          maxToolCalls: 30, toolTimeoutMs: 30_000, toolResultLimit: 60_000, timeoutMs: 900_000,
          commandAuthorAssociations: ['OWNER', 'MEMBER', 'COLLABORATOR'], defaultInstructions: '', models: [],
        },
      } })
      expect(JSON.stringify(descriptor)).not.toMatch(/unit-test-secret|personalAccessToken|test-mcp-secret|mcp|appId|privateKeyPath|uiSettings/)

      const withRepos = { ...config, repositories: ['owner/one', 'owner/two'], review: { maxToolCalls: 8 } }
      await entry.update({ config: withRepos })
      await vi.waitFor(() => expect(status()).toEqual({ state: 'running', repositories: 2 }))
      expect(entry.fiber?.effectiveConfig).toBe(owner)
      expect(ctx.settings.describe()[0]?.value).toMatchObject({ repositories: withRepos.repositories, review: { maxToolCalls: 8 } })
      await vi.waitFor(() => expect(fetch.mock.calls.map(([url]) => String(url))).toEqual(expect.arrayContaining([
        'https://api.github.com/repos/owner/one/pulls?state=open&per_page=100&page=1',
        'https://api.github.com/repos/owner/two/pulls?state=open&per_page=100&page=1',
      ])))

      // Syntactically valid volatile values may still be semantically invalid.
      // Keep the last working poller, report failure, and allow a later correction.
      await entry.update({ config: { ...withRepos, repositories: ['invalid'] } })
      expect(status()).toEqual({ state: 'error', repositories: 2 })
      expect(open).toHaveBeenCalledTimes(2)
      expect(close).toHaveBeenCalledTimes(1)
      await entry.update({ config: withRepos })
      await vi.waitFor(() => expect(status()).toEqual({ state: 'running', repositories: 2 }))
      expect(open).toHaveBeenCalledTimes(2)

      // An ordinary (deployment) field goes through the Loader remount rather
      // than sharing stale credentials with the old Remote.
      await entry.update({ config: { ...withRepos, personalAccessToken: '' } })
      await ctx.loader.await()
      expect(entry.fiber?.effectiveConfig).not.toBe(owner)
      expect(ctx.get('githubReviewerCatalog').status()).toEqual({ state: 'unconfigured', repositories: 0 })
      expect(close).toHaveBeenCalledTimes(2)
      await ctx.loader.create({ id: 'second-reviewer', name: 'cordis:reviewer', config: { ...config, name: 'other' } })
      await ctx.loader.await()
      expect(ctx.get('githubReviewerCatalog').status()).toEqual({ state: 'unconfigured', repositories: 0 })
      expect(ctx.settings.describe().map(row => [row.ns, row.autoGenerate])).toEqual([[id, false], ['second-reviewer', false]])
    } finally { await ctx.fiber.dispose() }
  })

  it('fails activation when the same account name is already active', async () => {
    const keyPath = await tempKeyPath()
    vi.stubGlobal('fetch', vi.fn(async () => new Response('[]', { status: 200 })))
    const ctx = new Context()
    provideCoreServices(ctx)
    const fiber = await ctx.plugin(plugin, validConfig(keyPath))
    await vi.waitFor(() => expect(fiber.state).toBe(2)) // FiberState.ACTIVE
    await expect(ctx.plugin(plugin, validConfig(keyPath))).rejects.toThrow('already active')
    await fiber.dispose()
  })

  it('rejects account names that normalize to the same Session identity', async () => {
    const keyPath = await tempKeyPath()
    vi.stubGlobal('fetch', vi.fn(async () => new Response('[]', { status: 200 })))
    const ctx = new Context()
    provideCoreServices(ctx)
    const fiber = await ctx.plugin(plugin, validConfig(keyPath, { name: 'review/team' }))
    await vi.waitFor(() => expect(fiber.state).toBe(2)) // FiberState.ACTIVE
    await expect(ctx.plugin(plugin, validConfig(keyPath, { name: 'review_team' }))).rejects.toThrow('normalized account identity')
    await fiber.dispose()
  })

  it('allows secondary uiSettings:false accounts beside the singleton catalog Remote', async () => {
    const fetch = vi.fn(async () => new Response('[]', { status: 200 }))
    vi.stubGlobal('fetch', fetch)
    const ctx = new Context()
    const { open, close } = provideCoreServices(ctx)
    const authentication = {
      appId: '',
      installationId: '',
      privateKeyPath: '',
      personalAccessToken: 'github_pat_xxx',
    }

    const primary = await ctx.plugin(plugin, validConfig('', { ...authentication, uiSettings: true }))
    const secondary = await ctx.plugin(plugin, validConfig('', {
      ...authentication,
      name: 'secondary',
      uiSettings: false,
      repositories: ['owner/secondary'],
    }))

    await vi.waitFor(() => expect(fetch.mock.calls.some(([url]) => String(url).includes('/owner/secondary/pulls'))).toBe(true))
    expect(ctx.get('githubReviewerCatalog').status()).toEqual({ state: 'running', repositories: 1 })
    expect(open).toHaveBeenCalledTimes(1)
    await primary.dispose()
    expect(ctx.get('githubReviewerCatalog')).toBeUndefined()
    expect(close).not.toHaveBeenCalled()
    await secondary.dispose()
    expect(close).toHaveBeenCalledTimes(1)
  })

  it('activates with a personal access token and never exchanges an App JWT', async () => {
    const fetchMock = vi.fn(async () => new Response('[]', { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    const ctx = new Context()
    provideCoreServices(ctx)
    const fiber = await ctx.plugin(plugin, validConfig('', {
      appId: '',
      installationId: '',
      privateKeyPath: '',
      personalAccessToken: 'github_pat_xxx',
    }))
    await vi.waitFor(() => {
      expect(fetchMock.mock.calls.some(call => String(call[0]).includes('/pulls'))).toBe(true)
    })
    expect(fetchMock.mock.calls.some(call => String(call[0]).includes('/access_tokens'))).toBe(false)
    await fiber.dispose()
    expect(fiber.state).toBe(4) // FiberState.DISPOSED (const enum, not usable as a runtime value)
  })

  it('keeps reviewer core active when optional settings is absent', async () => {
    const keyPath = await tempKeyPath()
    const fetchMock = vi.fn(async (url: string | URL | Request) => {
      if (String(url).includes('/access_tokens')) {
        return new Response(JSON.stringify({ token: 'tok', expires_at: '2099-01-01T00:00:00Z' }), { status: 201 })
      }
      return new Response('[]', { status: 200 })
    })
    vi.stubGlobal('fetch', fetchMock)
    const ctx = new Context()
    provideCoreServices(ctx)

    const fiber = await ctx.plugin(plugin, validConfig(keyPath, { uiSettings: true }))

    await vi.waitFor(() => {
      expect(fetchMock.mock.calls.some(call => String(call[0]).includes('/repos/owner/repo/pulls'))).toBe(true)
    })
    expect(ctx.get('settings')).toBeUndefined()
    await fiber.dispose()
  })

  it('does not register a workspace or scan old sessions by default, even with both services mounted', async () => {
    const keyPath = await tempKeyPath()
    const ctx = new Context()
    provideCoreServices(ctx)
    const create = vi.fn()
    const list = vi.fn(async () => [])
    ctx.provide('workspaceRegistry', { create })
    ctx.provide('sessionPersistence', { list })
    vi.stubGlobal('fetch', vi.fn(async () => new Response('[]', { status: 200 })))
    const fiber = await ctx.plugin(plugin, validConfig(keyPath))
    try {
      await vi.waitFor(() => expect(ctx.get('githubReviewerCatalog').status().state).toBe('running'))
      expect(list).not.toHaveBeenCalled()
      expect(create).not.toHaveBeenCalled()
      await expect(access(join(dir, 'ws'))).rejects.toThrow()
    } finally { await fiber.dispose() }
  })

  it('registers the review workspace only when explicitly enabled', async () => {
    const keyPath = await tempKeyPath()
    const create = vi.fn(async () => ({}))
    vi.stubGlobal('fetch', vi.fn(async () => new Response('[]', { status: 200 })))
    const ctx = new Context()
    provideCoreServices(ctx)
    ctx.provide('workspaceRegistry', { create })
    const fiber = await ctx.plugin(plugin, validConfig(keyPath, { showInWorkspace: true, workspaceDir: join(dir, 'ws') }))
    await vi.waitFor(() => expect(create).toHaveBeenCalled())
    expect(create).toHaveBeenCalledWith(join(dir, 'ws'), 'GithubReviewer')
    await fiber.dispose()
    expect(fiber.state).toBe(4)
  })

  it('creates the workspace dir and registers when workspaceRegistry appears', async () => {
    const keyPath = await tempKeyPath()
    vi.stubGlobal('fetch', vi.fn(async () => new Response('[]', { status: 200 })))
    const ctx = new Context()
    provideCoreServices(ctx)
    const fiber = await ctx.plugin(plugin, validConfig(keyPath, { showInWorkspace: true, workspaceDir: join(dir, 'ws') }))
    await vi.waitFor(() => expect(fiber.state).toBe(2)) // FiberState.ACTIVE
    // No workspace registry yet: the companion fiber stays pending, so neither
    // the directory nor a registration exists.
    await expect(access(join(dir, 'ws'))).rejects.toThrow()
    // The registry arrives late: the companion activates through dependency
    // injection, creates the directory, and registers it.
    const create = vi.fn(async () => ({}))
    ctx.provide('workspaceRegistry', { create })
    await vi.waitFor(() => expect(create).toHaveBeenCalled(), { timeout: 5000 })
    expect(create).toHaveBeenCalledWith(join(dir, 'ws'), 'GithubReviewer')
    await vi.waitFor(async () => { await access(join(dir, 'ws')) })
    await fiber.dispose()
    expect(fiber.state).toBe(4)
  })

  it('still activates when workspace registration fails', async () => {
    const keyPath = await tempKeyPath()
    vi.stubGlobal('fetch', vi.fn(async () => new Response('[]', { status: 200 })))
    const ctx = new Context()
    provideCoreServices(ctx)
    ctx.provide('workspaceRegistry', {
      create: vi.fn(async () => { throw new Error('workspace backend unavailable') }),
    })
    const fiber = await ctx.plugin(plugin, validConfig(keyPath, { showInWorkspace: true, workspaceDir: join(dir, 'ws') }))
    await vi.waitFor(() => expect(fiber.state).toBe(2)) // FiberState.ACTIVE
    await fiber.dispose()
    expect(fiber.state).toBe(4)
  })

  it('does nothing to the workspace when workspaceRegistry is absent', async () => {
    const keyPath = await tempKeyPath()
    vi.stubGlobal('fetch', vi.fn(async () => new Response('[]', { status: 200 })))
    const ctx = new Context()
    provideCoreServices(ctx)
    const fiber = await ctx.plugin(plugin, validConfig(keyPath, { showInWorkspace: true, workspaceDir: join(dir, 'ws') }))
    await vi.waitFor(() => expect(fiber.state).toBe(2)) // FiberState.ACTIVE
    // The companion stays pending without the registry: no directory, no
    // registration — and the reviewer itself is unaffected.
    await expect(access(join(dir, 'ws'))).rejects.toThrow()
    await fiber.dispose()
    expect(fiber.state).toBe(4)
  })

  it('disposes the pending workspace companion with the reviewer', async () => {
    const keyPath = await tempKeyPath()
    vi.stubGlobal('fetch', vi.fn(async () => new Response('[]', { status: 200 })))
    const ctx = new Context()
    provideCoreServices(ctx)
    const workspaceDir = join(dir, 'ws')
    const fiber = await ctx.plugin(plugin, validConfig(keyPath, { showInWorkspace: true, workspaceDir }))
    await vi.waitFor(() => expect(fiber.state).toBe(2)) // FiberState.ACTIVE
    await fiber.dispose()

    const create = vi.fn(async () => ({}))
    ctx.provide('workspaceRegistry', { create })
    await new Promise(resolve => setTimeout(resolve, 20))

    expect(create).not.toHaveBeenCalled()
    await expect(access(workspaceDir)).rejects.toThrow()
  })

  it('activates with review.models configured; model resolution is deferred to session creation', async () => {
    const keyPath = await tempKeyPath()
    vi.stubGlobal('fetch', vi.fn(async () => new Response('[]', { status: 200 })))
    const ctx = new Context()
    provideCoreServices(ctx)
    // No llm service and an unresolvable list: activation must still succeed —
    // the resolution (and its abort) happens when the first PR session is created.
    const fiber = await ctx.plugin(plugin, validConfig(keyPath, {
      review: { models: [{ provider: 'prov-a', model: 'model-a' }] },
    }))
    await vi.waitFor(() => expect(fiber.state).toBe(2)) // FiberState.ACTIVE
    await fiber.dispose()
    expect(fiber.state).toBe(4)
  })

  it('keeps the UI shell active when auth modes are mixed', async () => {
    const keyPath = await tempKeyPath()
    const ctx = new Context()
    provideCoreServices(ctx)
    const fiber = await ctx.plugin(plugin, validConfig(keyPath, { personalAccessToken: 'ghp_xxx' }))
    expect(fiber.state).toBe(2)
    await fiber.dispose()
  })

  it('stays pending when the storage-domain service is not mounted', async () => {
    const keyPath = await tempKeyPath()
    const ctx = new Context()
    ctx.provide('agents', { create: vi.fn(), resume: vi.fn() })
    ctx.provide('sessions', { flush: vi.fn(async () => true) })
    ctx.provide('agentDefaultModel', { currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-chat' }) })
    const fiber = ctx.plugin(plugin, validConfig(keyPath))
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(fiber.state).toBe(0) // FiberState.PENDING (const enum, not usable as a runtime value)
    await fiber.dispose()
  })
})
