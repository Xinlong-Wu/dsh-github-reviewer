/** Serialized startup, replacement and rollback of one account's reviewer runtime. */

import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { ResolvedAccountConfig } from './config.ts'
import type { PollLogger } from './logger.ts'
import type { AccessibleRepository, ReviewerStatus } from './repository-catalog-contract.ts'
import type { ReviewOutcomes } from './repository-catalog-contract.ts'
import { ReviewerRuntime } from './reviewer-runtime.ts'

/** Runtime face used by the controller and its deterministic tests. */
export interface RestartableReviewerRuntime {
  readonly config: ResolvedAccountConfig
  readonly generation: number
  listAccessibleRepositories?(signal?: AbortSignal): Promise<AccessibleRepository[]>
  outcomes?(sessionIds: readonly string[]): Promise<ReviewOutcomes>
  dispose(): Promise<void>
}

export type ReviewerRuntimeFactory = (
  config: ResolvedAccountConfig,
  generation: number,
  signal: AbortSignal,
) => Promise<RestartableReviewerRuntime>

function sameConfig(left: ResolvedAccountConfig | undefined, right: ResolvedAccountConfig): boolean {
  return left !== undefined && JSON.stringify(left) === JSON.stringify(right)
}

export class ReviewerRestartController {
  private current?: RestartableReviewerRuntime
  private state: ReviewerStatus['state'] = 'unconfigured'
  private readonly lifetime = new AbortController()
  private transition = Promise.resolve()
  private revision = 0
  private generation = 0
  private disposal?: Promise<void>

  constructor(
    private readonly factory: ReviewerRuntimeFactory,
    private readonly logger: PollLogger,
    private readonly onCommit: (config: ResolvedAccountConfig) => void = () => {},
  ) {}

  static production(
    ctx: Context,
    logger: PollLogger,
    onCommit: (config: ResolvedAccountConfig) => void,
    onSessionReady: (sessionId: SessionId, workspaceDir: string) => void,
  ): ReviewerRestartController {
    return new ReviewerRestartController(
      (config, generation, signal) => ReviewerRuntime.start(ctx, config, logger, generation, onSessionReady, signal),
      logger,
      onCommit,
    )
  }

  /** Enqueue valid settings. Superseded queued requests do no work. Loader's emit does not await listeners. */
  request(config: ResolvedAccountConfig): Promise<void> {
    if (this.lifetime.signal.aborted) return this.transition
    const revision = ++this.revision
    this.state = 'starting'
    this.transition = this.transition.then(async () => {
      if (this.revision !== revision) return
      if (!sameConfig(this.current?.config, config)) {
        const previous = this.current?.config
        await this.stopCurrent()
        if (this.lifetime.signal.aborted) return
        try {
          await this.start(config)
        } catch (error) {
          if (this.lifetime.signal.aborted) return
          this.logger.warn('github reviewer runtime restart failed')
          if (previous !== undefined) {
            await this.start(previous)
            if (!this.lifetime.signal.aborted) this.logger.warn('github reviewer runtime restored the previous configuration')
          }
          throw error
        }
      }
      if (this.revision === revision) this.state = config.repositories.length ? 'running' : 'idle'
    }).catch(() => {
      if (this.revision === revision) this.state = 'error'
      this.logger.warn('github reviewer could not apply the requested configuration')
    })
    return this.transition
  }

  /** Do not replace a healthy generation with malformed live settings. */
  reject(state: 'error' | 'unconfigured'): void {
    if (this.lifetime.signal.aborted) return
    ++this.revision
    this.state = state
  }

  status(): ReviewerStatus {
    return { state: this.state, repositories: this.current?.config.repositories.length ?? 0 }
  }

  /** Join any in-flight startup (including rollback), then release the last generation. */
  dispose(): Promise<void> {
    if (this.disposal !== undefined) return this.disposal
    ++this.revision
    this.lifetime.abort()
    return this.disposal = this.transition.then(() => this.stopCurrent())
  }

  /** List repositories visible to the current committed runtime credential. */
  async listAccessibleRepositories(signal?: AbortSignal): Promise<AccessibleRepository[]> {
    if (this.lifetime.signal.aborted) throw new Error('github reviewer restart controller is disposed')
    if (this.current?.listAccessibleRepositories === undefined) {
      throw new Error('github reviewer runtime is temporarily unavailable')
    }
    return this.current.listAccessibleRepositories(signal)
  }

  async outcomes(sessionIds: readonly string[]): Promise<ReviewOutcomes> {
    if (this.lifetime.signal.aborted) throw new Error('github reviewer restart controller is disposed')
    if (this.current?.outcomes === undefined) return { items: sessionIds.map(sessionId => ({ sessionId, state: 'uncertain' as const })) }
    return this.current.outcomes(sessionIds)
  }

  currentConfig(): ResolvedAccountConfig | undefined {
    return this.current?.config
  }

  private async stopCurrent(): Promise<void> {
    const previous = this.current
    this.current = undefined
    await previous?.dispose()
  }

  private async start(config: ResolvedAccountConfig): Promise<void> {
    const candidate = await this.factory(config, ++this.generation, this.lifetime.signal)
    if (this.lifetime.signal.aborted) {
      await candidate.dispose()
      return
    }
    try {
      this.onCommit(config)
      this.current = candidate
    } catch (error) {
      await candidate.dispose()
      throw error
    }
  }
}
