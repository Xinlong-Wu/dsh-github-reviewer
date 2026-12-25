import { describe, expect, it, vi } from 'vitest'
import type { ResolvedAccountConfig } from '../src/config.ts'
import { ReviewerRestartController, type RestartableReviewerRuntime } from '../src/restart-controller.ts'
import { recordingLogger } from '../src/logger.ts'

function account(repository: string): ResolvedAccountConfig {
  return {
    name: 'reviewer',
    uiSettings: true,
    appId: '1',
    installationId: '2',
    privateKeyPath: '/key.pem',
    personalAccessToken: '',
    baseUrl: 'https://api.github.com',
    webUrl: 'https://github.com',
    pollIntervalMs: 120_000,
    repositories: [repository],
    workspaceDir: '/tmp/reviewer',
    showInWorkspace: false,
    workspaceTitle: 'GithubReviewer',
    review: {
      maxToolCalls: 30,
      toolTimeoutMs: 30_000,
      toolResultLimit: 60_000,
      timeoutMs: 900_000,
      defaultInstructions: '',
      commandAuthorAssociations: ['OWNER'],
      models: [],
    },
    mcp: { command: 'github-mcp-server', args: ['stdio'], env: {}, cwd: '' },
  }
}

function fakeRuntime(config: ResolvedAccountConfig, generation: number, disposed: number[]): RestartableReviewerRuntime {
  return {
    config,
    generation,
    dispose: vi.fn(async () => { disposed.push(generation) }),
  }
}

describe('ReviewerRestartController', () => {
  it('awaits initial startup and commits its config', async () => {
    const disposed: number[] = []
    const factory = vi.fn(async (config: ResolvedAccountConfig, generation: number) => fakeRuntime(config, generation, disposed))
    const controller = new ReviewerRestartController(factory, recordingLogger([]))

    await controller.request(account('owner/one'))

    expect(controller.currentConfig()?.repositories).toEqual(['owner/one'])
    expect(factory).toHaveBeenCalledTimes(1)
    await controller.dispose()
    expect(disposed).toEqual([1])
  })

  it('serializes duplicate startup and coalesces queued live edits', async () => {
    const starts: string[] = []
    const disposed: number[] = []
    let resolveStart!: () => void
    const opening = new Promise<void>(resolve => { resolveStart = resolve })
    const controller = new ReviewerRestartController(async (config, gen) => {
      starts.push(config.repositories[0]!)
      await opening
      return fakeRuntime(config, gen, disposed)
    }, recordingLogger([]))
    const pending = controller.request(account('a/one'))
    await vi.waitFor(() => expect(starts).toEqual(['a/one']))
    expect(controller.status()).toEqual({ state: 'starting', repositories: 0 })
    void controller.request(account('a/two'))
    const latest = controller.request(account('a/three'))
    resolveStart()
    await Promise.all([pending, latest])
    expect(starts).toEqual(['a/one', 'a/three'])
    expect(disposed).toEqual([1])
    expect(controller.status()).toEqual({ state: 'running', repositories: 1 })
    await controller.dispose()
  })

  it('teardown joins in-flight startup, does not commit it, and drops queued starts', async () => {
    let unblock!: () => void
    const opening = new Promise<void>(resolve => { unblock = resolve })
    const disposed: number[] = []
    const commit = vi.fn()
    const factory = vi.fn(async (config: ResolvedAccountConfig, generation: number, signal: AbortSignal) => {
      await opening
      expect(signal.aborted).toBe(true)
      return fakeRuntime(config, generation, disposed)
    })
    const controller = new ReviewerRestartController(factory, recordingLogger([]), commit)
    void controller.request(account('a/one'))
    await vi.waitFor(() => expect(factory).toHaveBeenCalledOnce())
    void controller.request(account('a/two'))
    const stopped = controller.dispose()
    expect(controller.dispose()).toBe(stopped)
    unblock()
    await stopped
    expect(factory).toHaveBeenCalledOnce()
    expect(commit).not.toHaveBeenCalled()
    expect(controller.currentConfig()).toBeUndefined()
    expect(disposed).toEqual([1])
  })

  it('forwards repository catalogs only through the committed runtime', async () => {
    const repositories = [{ owner: 'owner', repository: 'repo', fullName: 'owner/repo', private: true }]
    const listAccessibleRepositories = vi.fn(async () => repositories)
    const factory = vi.fn(async (config: ResolvedAccountConfig, generation: number): Promise<RestartableReviewerRuntime> => ({
      ...fakeRuntime(config, generation, []),
      listAccessibleRepositories,
    }))
    const controller = new ReviewerRestartController(factory, recordingLogger([]))

    await expect(controller.listAccessibleRepositories()).rejects.toThrow('unavailable')
    await controller.request(account('owner/repo'))
    await expect(controller.listAccessibleRepositories()).resolves.toEqual(repositories)
    expect(listAccessibleRepositories).toHaveBeenCalledTimes(1)
    await controller.dispose()
    await expect(controller.listAccessibleRepositories()).rejects.toThrow('disposed')
  })

  it('does not restart for a deeply equal config', async () => {
    const factory = vi.fn(async (config: ResolvedAccountConfig, generation: number) => fakeRuntime(config, generation, []))
    const controller = new ReviewerRestartController(factory, recordingLogger([]))
    const initial = account('owner/one')
    await controller.request(initial)

    controller.request(structuredClone(initial))
    await new Promise(resolve => setTimeout(resolve, 10))

    expect(factory).toHaveBeenCalledTimes(1)
    await controller.dispose()
  })

  it('replaces a runtime without overlapping generations', async () => {
    const events: string[] = []
    const factory = vi.fn(async (config: ResolvedAccountConfig, generation: number) => {
      events.push(`start:${generation}:${config.repositories[0]}`)
      return {
        config,
        generation,
        dispose: async () => { events.push(`stop:${generation}`) },
      }
    })
    const controller = new ReviewerRestartController(factory, recordingLogger([]))
    await controller.request(account('owner/one'))

    controller.request(account('owner/two'))
    await vi.waitFor(() => expect(controller.currentConfig()?.repositories).toEqual(['owner/two']))

    expect(events).toEqual(['start:1:owner/one', 'stop:1', 'start:2:owner/two'])
    await controller.dispose()
  })

  it('rolls back operationally when candidate startup fails', async () => {
    const lines: string[] = []
    let attempts = 0
    const factory = vi.fn(async (config: ResolvedAccountConfig, generation: number) => {
      attempts += 1
      if (config.repositories[0] === 'owner/bad') throw new Error('candidate failed')
      return fakeRuntime(config, generation, [])
    })
    const controller = new ReviewerRestartController(factory, recordingLogger(lines))
    await controller.request(account('owner/good'))

    controller.request(account('owner/bad'))
    await vi.waitFor(() => expect(attempts).toBe(3))

    expect(controller.currentConfig()?.repositories).toEqual(['owner/good'])
    expect(controller.status()).toEqual({ state: 'error', repositories: 1 })
    expect(lines.some(line => line.includes('restart failed'))).toBe(true)
    expect(lines.some(line => line.includes('restored the previous'))).toBe(true)
    await controller.dispose()
  })

  it('keeps the controller recoverable after candidate and rollback both fail', async () => {
    let failOld = false
    const factory = vi.fn(async (config: ResolvedAccountConfig, generation: number) => {
      const repo = config.repositories[0]
      if (repo === 'owner/bad' || (repo === 'owner/old' && failOld)) throw new Error(`failed ${repo}`)
      return fakeRuntime(config, generation, [])
    })
    const controller = new ReviewerRestartController(factory, recordingLogger([]))
    await controller.request(account('owner/old'))
    failOld = true

    controller.request(account('owner/bad'))
    await vi.waitFor(() => expect(controller.currentConfig()).toBeUndefined())
    failOld = false
    controller.request(account('owner/recovered'))
    await vi.waitFor(() => expect(controller.currentConfig()?.repositories).toEqual(['owner/recovered']))

    await controller.dispose()
  })
})
