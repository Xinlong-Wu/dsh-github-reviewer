/**
 * `dsh-github-reviewer`: a DeepSeek Harness plugin that polls configured
 * GitHub repositories for open pull requests and posts automated COMMENT
 * reviews through one persistent harness Agent and session per PR.
 * @module dsh-github-reviewer
 */

import { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/cordis-plugin-loader'
import type {} from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent-default-model'
import type {} from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-persistence'
import type {} from '@deepseek-ai/dsh-settings'
import type {} from '@deepseek-ai/dsh-storage-domain'
import type {} from '@deepseek-ai/dsh-workspace'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import {
  Config,
  DEFAULT_ACCOUNT_NAME,
  MissingRuntimeConfiguration,
  normalizeAccountConfig,
  validateAccountRuntime,
} from './config.ts'
import type { Config as PluginConfig } from './config.ts'
import { StaticTokenSource } from './github/auth.ts'
import { cordisLogger } from './poller.ts'
import type { RepositoryCatalog, ReviewerStatus, ReviewOutcomes } from './repository-catalog-contract.ts'
import { ReviewerRestartController } from './restart-controller.ts'
import { sessionKeyPrefix } from './session-key.ts'
import { WorkspaceCoordinator } from './workspace-coordinator.ts'

export { Config }
export type {
  Config as GithubReviewerConfig,
  McpConfig,
  ResolvedAccountConfig,
  ReviewConfig,
  ReviewerSettings,
  ReviewModel,
} from './config.ts'
export type { ReviewGuardState, TurnSlot } from './github/guard.ts'
export type { PullRequest, Repository, ReviewInstructions } from './github/model.ts'
export { StaticTokenSource }
export type { TokenSource } from './github/auth.ts'
export type { ReviewDriver } from './poller.ts'
export type { AccessibleRepository, RepositoryCatalog, ReviewerStatus } from './repository-catalog-contract.ts'

/** Construction options supplied by the owning function plugin. */
export interface RepositoryCatalogRemoteConfig {
  controller: ReviewerRestartController
  logger: ReturnType<typeof cordisLogger>
}

/**
 * Read-only Remote namespace consumed by this package's browser settings card.
 */
export class RepositoryCatalogRemote extends TypertRemoteService {
  constructor(
    ctx: Context,
    private readonly options: RepositoryCatalogRemoteConfig,
  ) {
    super(ctx, 'githubReviewerCatalog')
  }

  /** A secret-free runtime snapshot; this call never contacts GitHub. */
  @Remote
  status(): ReviewerStatus {
    return this.options.controller.status()
  }

  /** Return the current credential's accessible repository catalog. */
  @Remote
  async repositories(signal?: AbortSignal): Promise<RepositoryCatalog> {
    try {
      return { repositories: await this.options.controller.listAccessibleRepositories(signal) }
    } catch (error) {
      if (signal?.aborted) throw error
      this.options.logger.warn('github reviewer repository catalog failed')
      throw new Error('github repository catalog is unavailable')
    }
  }

  @Remote
  async outcomes(sessionIds: string[]): Promise<ReviewOutcomes> {
    return this.options.controller.outcomes(sessionIds)
  }
}

/** Cordis plugin name used by loader diagnostics. */
export const name = 'github-reviewer'

/** Required core services; settings and workspace remain optional companions. */
export const inject = ['agents', 'sessions', 'agentDefaultModel', 'storageDomain']

/** Account-name leases prevent concurrent instances from sharing cursor/session identities. */
const activeAccounts = new WeakMap<Context, Set<string>>()

function acquireAccount(ctx: Context, name: string): () => void {
  const identity = sessionKeyPrefix(name)
  const root = ctx[Context.root]
  const accounts = activeAccounts.get(root) ?? new Set<string>()
  if (accounts.has(identity)) {
    throw new Error(
      `github-reviewer.${name} is already active under a normalized account identity; `
      + 'two instances would share cursor and session identities',
    )
  }
  accounts.add(identity)
  activeAccounts.set(root, accounts)
  return () => { accounts.delete(identity) }
}

/**
 * Start the composition-configured runtime, then attach optional settings and
 * workspace companions without making either service a core dependency.
 */
export async function apply(ctx: Context, config: PluginConfig): Promise<void> {
  const accountName = config.name?.trim() || DEFAULT_ACCOUNT_NAME
  const logger = cordisLogger(ctx.logger)
  // Default to the review panel alone. Neither scan history nor register a
  // workspace unless the deployment explicitly enables the legacy grouping.
  const workspace = config.showInWorkspace !== true ? undefined : new WorkspaceCoordinator(logger, async (signal) => {
    const headers = new Map(ctx.sessions.list().map(session => [session.header.id, session.header]))
    const persistence = ctx.get('sessionPersistence')
    if (persistence === undefined) return { headers: [...headers.values()], complete: false }
    try {
      for (const snapshot of await persistence.list({ signal })) headers.set(snapshot.header.id, snapshot.header)
      return { headers: [...headers.values()], complete: true }
    } catch (error) {
      if (signal.aborted) throw error
      logger.warn(`github reviewer persisted session listing failed: ${String(error)}`)
      return { headers: [...headers.values()], complete: false }
    }
  })
  const controller = ReviewerRestartController.production(
    ctx,
    logger,
    account => { workspace?.request(account) },
    (sessionId, workspaceDir) => { workspace?.requestSession(sessionId, workspaceDir) },
  )
  ctx.effect(() => {
    const release = acquireAccount(ctx, accountName)
    return async () => {
      try {
        await controller.dispose()
      } finally {
        try { await workspace?.dispose() } finally { release() }
      }
    }
  }, `github-reviewer.${accountName}`)

  if (workspace) {
    ctx.inject(['sessionPersistence'], () => { workspace.refreshExistingSessions() })
    ctx.inject(['workspaceRegistry'], dep => workspace.attach(dep.workspaceRegistry))
  }
  // The sidebar supplies our only form. Do not render a generic page for it
  // or for the additional, composition-managed accounts.
  ctx.inject(['settings'], dep => dep.settings.configure({ auto: false }, ctx.fiber))

  // DSH keys ConfigForms by the local Loader entry id, not the account name.
  const entry = ctx.fiber.entry
  if (config.uiSettings !== false && (entry === undefined || entry.options.id === 'github-reviewer')) {
    await ctx.plugin(RepositoryCatalogRemote, { controller, logger })
  }

  const applyLiveConfig = (): void => {
    try {
      const next = normalizeAccountConfig(config)
      validateAccountRuntime(next.name, next)
      void controller.request(next)
    } catch (error) {
      const incomplete = error instanceof MissingRuntimeConfiguration
      controller.reject(incomplete ? 'unconfigured' : 'error')
      if (incomplete) logger.info('github reviewer is waiting for deployment configuration')
      else logger.warn('github reviewer rejected invalid configuration')
    }
  }
  ctx.on('loader/volatile-update', applyLiveConfig)
  applyLiveConfig()
}
