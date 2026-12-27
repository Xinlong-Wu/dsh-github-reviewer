/** One replaceable GitHub reviewer runtime generation, owned by the controller. */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent-default-model'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-persistence'
import { AgentRunner } from './agent-runner.ts'
import type { ResolvedAccountConfig } from './config.ts'
import { acquireCursorStore } from './cursor-store.ts'
import { AppTokenSource, StaticTokenSource } from './github/auth.ts'
import { GitHubClient } from './github/client.ts'
import type { PollLogger } from './logger.ts'
import type { AccessibleRepository } from './repository-catalog-contract.ts'
import type { ReviewOutcomes } from './repository-catalog-contract.ts'
import { AccountPoller } from './poller.ts'

export class ReviewerRuntime {
  private disposal?: Promise<void>
  private readonly catalogLifetime = new AbortController()

  private constructor(
    readonly config: ResolvedAccountConfig,
    readonly generation: number,
    private readonly client: GitHubClient,
    private readonly poller: AccountPoller,
    private readonly closeStore: () => Promise<void>,
  ) {}

  /** Start one initialized generation unless its owning plugin is tearing down. */
  static async start(
    ctx: Context,
    account: ResolvedAccountConfig,
    logger: PollLogger,
    generation: number,
    onSessionReady: (sessionId: SessionId, workspaceDir: string) => void,
    signal: AbortSignal,
  ): Promise<ReviewerRuntime> {
    const tokenSource = account.personalAccessToken !== ''
      ? new StaticTokenSource(account.personalAccessToken)
      : await AppTokenSource.fromFile(account.appId, account.installationId, account.privateKeyPath, account.baseUrl)
    signal.throwIfAborted()
    const client = new GitHubClient(account.baseUrl, tokenSource)
    const lease = await acquireCursorStore(ctx.storageDomain, account.name)
    try {
      await lease.store.load()
      signal.throwIfAborted()
      const sessionPersistence = ctx.get('sessionPersistence')
      const sessionTitle = ctx.get('sessionTitle')
      const llm = ctx.get('llm')
      const runner = new AgentRunner({
        accountName: account.name,
        account,
        client,
        agents: ctx.agents,
        sessions: ctx.sessions,
        agentDefaultModel: ctx.agentDefaultModel,
        ...llm === undefined ? {} : { llm },
        ...sessionTitle === undefined ? {} : { sessionTitle },
        ...sessionPersistence === undefined ? {} : { sessionPersistence },
        onSessionReady: sessionId => { onSessionReady(sessionId, account.workspaceDir) },
        tokenSource,
        logger,
      })
      const poller = new AccountPoller({
        accountName: account.name, account, client, tokenSource, store: lease.store, driver: runner, logger,
      })
      logger.info(`github reviewer generation=${generation} account=${account.name} repos=${account.repositories.length}`)
      if (account.repositories.length > 0) poller.start()
      return new ReviewerRuntime(account, generation, client, poller, lease.release)
    } catch (error) {
      await lease.release()
      throw error
    }
  }

  /** List repositories visible to this generation's credential (also works when idle). */
  listAccessibleRepositories(signal?: AbortSignal): Promise<AccessibleRepository[]> {
    const lifetime = this.catalogLifetime.signal
    return this.client.listAccessibleRepositories(this.config.personalAccessToken !== '' ? 'user' : 'installation',
      signal === undefined ? lifetime : AbortSignal.any([signal, lifetime]))
  }

  outcomes(sessionIds: readonly string[]): Promise<ReviewOutcomes> { return this.poller.outcomes(sessionIds) }

  /** Close this account's lease only after every poll and active review has stopped. */
  dispose(): Promise<void> {
    this.catalogLifetime.abort()
    return this.disposal ??= this.poller.dispose().finally(this.closeStore)
  }
}
