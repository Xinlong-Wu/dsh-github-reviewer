import { describe, expect, it, vi } from 'vitest'
import type { ConfigForm, ConfigFormSnapshot } from '@deepseek-ai/dsh-client-ui-settings/client'
import type { SettingsPathOpView } from '@deepseek-ai/dsh-api-remotes/client'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import { GithubReviewerCardController, type ReviewerServices } from '../src/client/controller.ts'
import type { ReviewerStatus, RepositoryCatalog } from '../src/repository-catalog-contract.ts'
import type { ReviewerSettings } from '../src/settings-contract.ts'

const value: ReviewerSettings = {
  pollIntervalMs: 120000, repositories: ['owner/repo'], workspaceDir: '/tmp/reviewer', workspaceTitle: 'GithubReviewer',
  review: { maxToolCalls: 30, toolTimeoutMs: 30000, toolResultLimit: 60000, timeoutMs: 900000,
    defaultInstructions: '', commandAuthorAssociations: ['OWNER'], models: [] },
}
const health: ReviewerStatus = { state: 'running', repositories: 1 }
const groups = [
  { id: 'openai', name: 'OpenAI', models: [{ id: 'gpt', name: 'GPT' }, { id: 'mini', name: 'Mini' }] },
  { id: 'deepseek', name: 'DeepSeek', models: [{ id: 'chat', name: 'Chat' }] },
]
function deferred<T>() {
  let resolve!: (answer: T) => void
  const promise = new Promise<T>(r => { resolve = r })
  return { resolve, promise }
}

/** ConfigForm publishes canonical snapshots before mutate() resolves, including its recovery read on conflict. */
function setup(overrides: Partial<ReviewerServices> = {}) {
  let current: ConfigFormSnapshot<ReviewerSettings> = { status: 'ready', value, base: value, user: {}, revision: 7, writable: true }
  const listeners = new Set<() => void>()
  function publish(patch: Partial<ConfigFormSnapshot<ReviewerSettings>>) {
    current = { ...current, ...patch }
    for (const fn of listeners) fn()
  }
  const mutate = vi.fn<ConfigForm<ReviewerSettings>['mutate']>(async (_ops, revision) => {
    if (revision !== current.revision) return false
    publish({ revision: revision + 1 })
    return true
  })
  const form: ConfigForm<ReviewerSettings> = {
    getSnapshot: () => current,
    subscribe(fn) { listeners.add(fn); return () => { listeners.delete(fn) } },
    mutate, set: vi.fn(), unset: vi.fn(),
  }
  const catalog = vi.fn<ReviewerServices['catalog']>(async () => ({ ok: true, value: {
    default: { provider: 'deepseek', model: 'chat' }, routableProviders: ['openai', 'deepseek'], groups, failures: [],
  } }))
  const services = { form: vi.fn(() => form), ensureSettings: vi.fn(async () => {}),
    catalog, status: vi.fn(async () => health), repositories: vi.fn(async () => ({ repositories: [] })), ...overrides }
  const controller = new GithubReviewerCardController(services)
  for (const action of ['models', 'repositories', 'mutate'] as const) controller.setAccess(action, true)
  const face = controller.inject()
  const snapshot = face.hooks.githubReviewerCard.getSnapshot
  async function open() {
    const close = face.open()
    await vi.waitFor(() => expect(snapshot().form).toBe('ready'))
    return close
  }
  return { controller, face, snapshot, services, catalog, listeners, publish, open, mutate }
}

describe('shared reviewer editor', () => {
  it('does no I/O before opening, checks the real owner before reading settings or models, and retries', async () => {
    const status = vi.fn<ReviewerServices['status']>().mockRejectedValueOnce(new Error('no UI owner')).mockResolvedValue(health)
    const h = setup({ status })
    h.controller.reconnect()
    expect(status).not.toHaveBeenCalled()
    h.face.open()
    await vi.waitFor(() => expect(h.snapshot().checking).toBe(false))
    expect(h.snapshot().health).toBeNull()
    h.face.ensureRepositoryCatalog()
    h.face.edit('workspaceTitle', 'not allowed')
    h.face.save()
    await Promise.resolve()
    expect(h.services.form).not.toHaveBeenCalled()
    expect(h.catalog).not.toHaveBeenCalled()
    expect(h.services.repositories).not.toHaveBeenCalled()
    expect(h.mutate).not.toHaveBeenCalled()
    expect(h.snapshot().dirty).toBe(false)
    h.face.refresh()
    await vi.waitFor(() => expect(h.snapshot().health).toEqual(health))
    expect(h.catalog).toHaveBeenCalledOnce()
    await h.controller.dispose()
  })

  it('recovers a failed first settings read and waits for the namespace before loading models', async () => {
    const ensureSettings = vi.fn<ReviewerServices['ensureSettings']>().mockRejectedValueOnce(new Error('offline')).mockResolvedValue(undefined)
    const h = setup({ ensureSettings })
    h.publish({ status: 'loading', value: undefined })
    h.face.open()
    await vi.waitFor(() => expect(h.snapshot().form).toBe('error'))
    expect(h.catalog).not.toHaveBeenCalled()
    h.publish({ status: 'unavailable', value: undefined })
    await h.controller.refresh()
    expect(h.snapshot().form).toBe('unavailable')
    expect(h.catalog).not.toHaveBeenCalled()
    h.publish({ status: 'ready', value })
    await vi.waitFor(() => expect(h.catalog).toHaveBeenCalledOnce())
    expect(h.snapshot().fields.workspaceTitle.text).toBe(value.workspaceTitle)
    await h.controller.dispose()
  })

  it('fences late status after reconnect, close and dispose, retaining the draft between surfaces', async () => {
    const late = deferred<ReviewerStatus>()
    const status = vi.fn<ReviewerServices['status']>().mockImplementationOnce(() => late.promise).mockResolvedValue(health)
    const h = setup({ status })
    const close = h.face.open()
    h.controller.reconnect()
    await vi.waitFor(() => expect(h.snapshot().health).toEqual(health))
    late.resolve({ state: 'starting', repositories: 0 })
    await late.promise
    expect(h.snapshot().health).toEqual(health)
    h.face.edit('workspaceTitle', 'Shared draft')
    close()
    expect(h.listeners.size).toBe(0)
    h.controller.reconnect()
    expect(status).toHaveBeenCalledTimes(2)
    await h.open()
    expect(h.snapshot().fields.workspaceTitle.text).toBe('Shared draft')
    expect(h.listeners.size).toBe(1)
    const afterDispose = deferred<ReviewerStatus>()
    status.mockReturnValueOnce(afterDispose.promise)
    h.face.refresh()
    await h.controller.dispose()
    afterDispose.resolve({ state: 'error', repositories: 0 })
    await afterDispose.promise
    expect(h.snapshot().health).toEqual(health)
    expect(h.listeners.size).toBe(0)
  })

  it('submits structured rows and scalar edits as one revision-fenced batch, invalidating health only on acceptance', async () => {
    const h = setup()
    await h.open()
    h.face.editRepository(0, 'owner', 'one')
    h.face.addRepository()
    h.face.editRepository(1, 'owner', 'two')
    h.face.editRepository(1, 'repository', 'repo')
    h.face.edit('pollIntervalMs', '60000')
    h.face.save()
    await vi.waitFor(() => expect(h.snapshot().dirty).toBe(false))
    expect(h.mutate).toHaveBeenCalledWith([
      { op: 'set', path: ['repositories'], value: ['one/repo', 'two/repo'] },
      { op: 'set', path: ['pollIntervalMs'], value: 60000 },
    ], 7)
    expect(h.services.status).toHaveBeenCalledTimes(2)
    expect(h.snapshot().saved).toBe(true)
    h.face.edit('workspaceTitle', 'Next edit')
    expect(h.snapshot().saved).toBe(false)
    h.face.discard()
    expect(h.snapshot().saved).toBe(false)
    await h.controller.dispose()
  })

  it('preserves drafts on actual ConfigForm revision conflicts and discards to the recovery view', async () => {
    const h = setup()
    await h.open()
    h.face.edit('workspaceTitle', 'Draft')
    h.publish({ revision: 8, value: { ...value, workspaceTitle: 'Elsewhere' } })
    h.face.save()
    await vi.waitFor(() => expect(h.snapshot().failed).toBe(true))
    expect(h.mutate).toHaveBeenCalledWith([{ op: 'set', path: ['workspaceTitle'], value: 'Draft' }], 7)
    expect(h.snapshot().fields.workspaceTitle.text).toBe('Draft')
    expect(h.services.status).toHaveBeenCalledTimes(1)
    expect(h.snapshot().saved).toBe(false)
    h.face.discard()
    expect(h.snapshot().fields.workspaceTitle.text).toBe('Elsewhere')
    expect(h.snapshot().dirty).toBe(false)
    await h.controller.dispose()
  })

  it('adopts canonical Host values without overwriting an edit made during a write', async () => {
    const h = setup()
    await h.open()
    const pending = deferred<boolean>()
    h.mutate.mockReturnValueOnce(pending.promise)
    h.face.edit('workspaceTitle', '  Draft  ')
    h.face.save()
    await vi.waitFor(() => expect(h.snapshot().saving).toBe(true))
    h.face.edit('pollIntervalMs', '60000')
    h.publish({ revision: 8, value: { ...value, workspaceTitle: 'Draft' }, user: { workspaceTitle: 'Draft' } })
    pending.resolve(true)
    await vi.waitFor(() => expect(h.snapshot().saving).toBe(false))
    expect(h.snapshot().fields.workspaceTitle).toMatchObject({ text: 'Draft', overridden: true })
    expect(h.snapshot().fields.pollIntervalMs.text).toBe('60000')
    expect(h.snapshot().saved).toBe(false)
    h.face.save()
    await vi.waitFor(() => expect(h.mutate).toHaveBeenCalledTimes(2))
    expect(h.mutate).toHaveBeenLastCalledWith([{ op: 'set', path: ['pollIntervalMs'], value: 60000 }], 8)
    await h.controller.dispose()
  })

  it('validates editable rows, saves an empty list, and restores inherited values with unset', async () => {
    const h = setup()
    await h.open()
    h.face.addRepository()
    h.face.save()
    await Promise.resolve()
    expect(h.snapshot().repositories.invalid).toBe(true)
    expect(h.mutate).not.toHaveBeenCalled()
    h.face.removeRepository(1)
    h.face.removeRepository(0)
    h.face.reset('workspaceTitle')
    h.face.save()
    await vi.waitFor(() => expect(h.mutate).toHaveBeenCalledOnce())
    expect(h.mutate).toHaveBeenCalledWith([
      { op: 'set', path: ['repositories'], value: [] }, { op: 'unset', path: ['workspaceTitle'] },
    ] satisfies SettingsPathOpView[], 7)
    await h.controller.dispose()
  })

  it('updates write access without dropping a draft and never writes when revoked or read-only', async () => {
    const h = setup()
    await h.open()
    h.face.edit('workspaceTitle', 'Draft')
    h.controller.setAccess('mutate', false)
    h.face.save()
    await Promise.resolve()
    expect(h.snapshot().writable).toBe(false)
    h.controller.setAccess('mutate', true)
    h.publish({ writable: false })
    h.face.save()
    await Promise.resolve()
    expect(h.mutate).not.toHaveBeenCalled()
    expect(h.snapshot().fields.workspaceTitle.text).toBe('Draft')
    await h.controller.dispose()
  })

  it('retains the prior model directory on transient failure, but clears it on permission loss', async () => {
    const h = setup()
    await h.open()
    h.catalog.mockResolvedValueOnce({ ok: false, error: new RemoteError('gateway/internal', 'offline', {}) })
    await h.controller.refreshModelCatalog()
    expect(h.snapshot().modelCatalog).toMatchObject({ error: 'offline', groups })
    h.face.addModel()
    h.face.addModel()
    h.face.editModelProvider(0, 'deepseek')
    h.face.moveModel(0, 1)
    h.face.save()
    await vi.waitFor(() => expect(h.mutate).toHaveBeenCalledWith([
      { op: 'set', path: ['review', 'models'], value: [{ provider: 'openai', model: 'gpt' }, { provider: 'deepseek', model: 'chat' }] },
    ], 7))
    h.controller.setAccess('models', false)
    expect(h.snapshot().modelCatalog.groups).toEqual([])
    h.face.retryModels()
    expect(h.catalog).toHaveBeenCalledTimes(2)
    await h.controller.dispose()
  })

  it('lazy-loads repositories, aborts old generations and keeps manual drafts on failure', async () => {
    const late = deferred<RepositoryCatalog>()
    const repositories = vi.fn<ReviewerServices['repositories']>().mockReturnValueOnce(late.promise)
      .mockRejectedValueOnce(new Error('offline')).mockResolvedValue({ repositories: [] })
    const h = setup({ repositories })
    await h.open()
    expect(repositories).not.toHaveBeenCalled()
    h.face.ensureRepositoryCatalog()
    h.face.ensureRepositoryCatalog()
    h.face.editRepository(0, 'owner', 'manual')
    h.face.retryRepositoryCatalog()
    await vi.waitFor(() => expect(h.snapshot().repositoryCatalog.error).toBe('offline'))
    expect(repositories.mock.calls[0]?.[0]?.aborted).toBe(true)
    late.resolve({ repositories: [{ owner: 'old', repository: 'repo', fullName: 'old/repo', private: false }] })
    await late.promise
    h.face.ensureRepositoryCatalog()
    expect(repositories).toHaveBeenCalledTimes(2)
    h.face.retryRepositoryCatalog()
    await vi.waitFor(() => expect(h.snapshot().repositoryCatalog.loaded).toBe(true))
    expect(h.snapshot().repositoryCatalog.repositories).toEqual([])
    h.controller.setAccess('repositories', false)
    h.face.ensureRepositoryCatalog()
    expect(repositories).toHaveBeenCalledTimes(3)
    expect(h.snapshot().repositories.rows[0]?.owner).toBe('manual')
    await h.controller.dispose()
  })
})
