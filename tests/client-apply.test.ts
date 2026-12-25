import { Context, Service } from '@deepseek-ai/cordis'
import type { ClientRemote } from '@deepseek-ai/dsh-api-remotes/client'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import type { AccessEffect } from '@deepseek-ai/dsh-api-remote-access/client'
import { whenAllowed } from '@deepseek-ai/dsh-api-remote-access/src/client/when-allowed.ts'
import type { ConfigForm } from '@deepseek-ai/dsh-client-ui-settings/client'
import { describe, expect, it, vi } from 'vitest'
import * as plugin from '../src/client/index.ts'
import type { GithubReviewerCardFace } from '../src/client/controller.ts'
import { en, zh } from '../src/client/locales.ts'
import type { ReviewerSettings } from '../src/settings-contract.ts'

const value: ReviewerSettings = {
  pollIntervalMs: 120000, repositories: [], workspaceDir: '', workspaceTitle: 'GithubReviewer',
  review: { maxToolCalls: 30, toolTimeoutMs: 30000, toolResultLimit: 60000, timeoutMs: 900000,
    defaultInstructions: '', commandAuthorAssociations: ['OWNER'], models: [] },
}

interface Registration { name: string; key?: string; id?: string; label?: () => string; inject?: () => GithubReviewerCardFace & { openReviewSession(id: string): void } }

/** Use real Cordis fiber/permission effects: fake only the browser shell and transport. */
function harness() {
  const root = new Context()
  const slots = new Map<string, Registration>()
  const permissions = new Map<string, { allowed: boolean; listeners: Set<() => void> }>()
  const current = (key: string) => {
    const grant = permissions.get(key) ?? { allowed: true, listeners: new Set<() => void>() }
    permissions.set(key, grant)
    return grant
  }
  function allow(key: string, allowed: boolean) {
    const grant = current(key)
    grant.allowed = allowed
    for (const listener of grant.listeners) listener()
  }
  class Access extends Service {
    constructor(ctx: Context) { super(ctx, 'remoteAccess') }
    whenAccess(key: string, install: () => AccessEffect) {
      const grant = current(key)
      return whenAllowed(this.ctx, {
        getSnapshot: () => grant.allowed,
        subscribe(fn) { grant.listeners.add(fn); return () => { grant.listeners.delete(fn) } },
      }, install, key)
    }
  }
  class Slots extends Service {
    constructor(ctx: Context) { super(ctx, 'slots') }
    inject(_key: string, install: () => () => void) { return this.ctx.effect(install) }
    register(row: Registration) { slots.set(row.name, row); return () => { slots.delete(row.name) } }
  }
  const catalog = vi.fn(async () => ({ ok: true as const, value: { groups: [], failures: [],
    default: { provider: 'p', model: 'm' }, routableProviders: [] } }))
  const status = vi.fn<ClientRemote['githubReviewerCatalog']['status']>(async () => ({ ok: true, value: { state: 'unconfigured', repositories: 0 } }))
  const repositories = vi.fn(async () => ({ ok: true as const, value: { repositories: [] } }))
  const remoteDisposer = vi.fn()
  class Remote extends Service {
    constructor(ctx: Context) { super(ctx, 'remote') }
    get models() { return { catalog } }
    get githubReviewerCatalog() { return { status, repositories } }
    async $mount() { return await this.ctx.effect(() => remoteDisposer) }
  }
  new Remote(root)
  new Access(root)
  new Slots(root)
  root.provide('remote.githubReviewerCatalog', { status, repositories })
  root.provide('remote.models', { catalog })
  const form: ConfigForm<ReviewerSettings> = {
    getSnapshot: () => ({ status: 'ready', value, base: value, user: {}, revision: 1, writable: true }),
    subscribe: () => () => {}, mutate: vi.fn(async () => true), set: vi.fn(), unset: vi.fn(),
  }
  const getForm = vi.fn(() => form)
  root.provide('configForms', { get: getForm, describe: () => ({ ensure: async () => {}, getSnapshot: () => ({ view: {} }) }) })
  let locale = en.title.toString()
  root.provide('locale', { register: () => () => {}, bind: () => () => locale })
  return { root, slots, catalog, status, repositories, getForm, remoteDisposer, allow, zh: () => { locale = zh.title } }
}

describe('GitHub Reviewer Client registration', () => {
  it('pairs the sidebar id with a session-independent main panel, staying lazy and disposing all effects', async () => {
    const h = harness()
    const openSession = vi.fn()
    h.root.provide('uiWorkspace', { openSession })
    const mounted = await h.root.plugin(plugin)
    try {
      await vi.waitFor(() => expect(h.slots.size).toBe(2))
      const main = h.slots.get('main')!
      const icon = h.slots.get('sidebar.panellist')!
      expect([main.key, icon.id]).toEqual(['github-reviewer', 'github-reviewer'])
      expect(icon.label?.()).toBe('GitHub Reviewer')
      h.zh()
      expect(icon.label?.()).toBe('GitHub 评审器')
      main.inject!().openReviewSession('github:team:org:repo:pr:17')
      expect(openSession).toHaveBeenCalledWith('github:team:org:repo:pr:17')
      expect(h.status).not.toHaveBeenCalled()
      expect(h.getForm).not.toHaveBeenCalled()
      expect(h.catalog).not.toHaveBeenCalled()
      const close = main.inject!().open()
      await vi.waitFor(() => expect(h.status).toHaveBeenCalledTimes(1))
      await vi.waitFor(() => expect(h.catalog).toHaveBeenCalledOnce())
      expect(h.getForm).toHaveBeenCalledWith('github-reviewer')
      expect(h.repositories).not.toHaveBeenCalled()
      h.root.emit('connection/reset')
      await vi.waitFor(() => expect(h.status).toHaveBeenCalledTimes(2))
      close()
    } finally { await mounted.dispose() }
    expect(h.slots.size).toBe(0)
    expect(h.remoteDisposer).toHaveBeenCalledOnce()
  })

  it('withdraws all surfaces when read access is lost, then reinstalls without fetching catalogs', async () => {
    const h = harness()
    h.allow('settings/describe', false)
    const mounted = await h.root.plugin(plugin)
    try {
      expect(h.slots.size).toBe(0)
      h.allow('settings/describe', true)
      await vi.waitFor(() => expect(h.slots.size).toBe(2))
      h.allow('githubReviewerCatalog/status', false)
      await vi.waitFor(() => expect(h.slots.size).toBe(0))
      expect(h.status).not.toHaveBeenCalled()
      expect(h.getForm).not.toHaveBeenCalled()
      h.allow('githubReviewerCatalog/status', true)
      await vi.waitFor(() => expect(h.slots.size).toBe(2))
    } finally { await mounted.dispose() }
  })

  it('keeps an unavailable Host singleton (including uiSettings: false) out of the settings and GitHub APIs', async () => {
    const h = harness()
    h.status.mockResolvedValue({ ok: false, error: new RemoteError('gateway/internal', 'Host service not available', {}) })
    const mounted = await h.root.plugin(plugin)
    try {
      await vi.waitFor(() => expect(h.slots.has('main')).toBe(true))
      const face = h.slots.get('main')!.inject!()
      face.open()
      await vi.waitFor(() => expect(face.hooks.githubReviewerCard.getSnapshot().checking).toBe(false))
      face.ensureRepositoryCatalog()
      face.retryModels()
      expect(face.hooks.githubReviewerCard.getSnapshot().health).toBeNull()
      expect(h.getForm).not.toHaveBeenCalled()
      expect(h.catalog).not.toHaveBeenCalled()
      expect(h.repositories).not.toHaveBeenCalled()
    } finally { await mounted.dispose() }
  })
})
