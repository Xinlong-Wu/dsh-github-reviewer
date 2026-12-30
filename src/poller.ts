/**
 * Account poll loop: lists open PRs per configured repository, triggers
 * reviews on new commits, and handles `/review` and `/bot` comment commands
 * on already-reviewed PRs. Review and chat turns are delegated to a
 * {@link ReviewDriver} (the agent runner), which drives them through the
 * harness agent loop and its per-PR sessions.
 * @module
 */

import type { ResolvedAccountConfig } from './config.ts'
import type { TokenSource } from './github/auth.ts'
import type { GitHubClient } from './github/client.ts'
import { GitHubRateLimitError } from './github/client.ts'
import {
  CURSOR_STATUS_REVIEWED,
  commentCheckSince,
  cursorKey,
  markCommentCheck,
  markCursor,
  markReviewFailure,
  markReviewing,
  markSkipped,
  clearSkip,
  recordProcessedComment,
  reviewBackoffActive,
  shouldProcessCursor,
} from './github/cursor.ts'
import type { CursorState } from './github/cursor.ts'
import type { BotContext, ReviewContext } from './github/guard.ts'
import { parseReviewerSessionKey } from './session-key.ts'
import type { ReviewOutcomes } from './repository-catalog-contract.ts'
import type { PullRequest, ReviewInstructions } from './github/model.ts'
import { fullName, parseRepository, shortSHA } from './github/model.ts'
import { sanitizeReviewPromptText } from './github/sanitizer.ts'
import { parseCommentCommand } from './github/commands.ts'
import { DEFAULT_REVIEW_INSTRUCTIONS } from './default-instructions.ts'
import type { CursorStore } from './cursor-store.ts'
import type { PollLogger } from './logger.ts'

export {
  cordisLogger,
  recordingLogger,
  silentLogger,
} from './logger.ts'
export type { PollLogger } from './logger.ts'

/** One review/chat driver: drives turns through the harness agent loop. */
export interface ReviewDriver {
  /** Drive one review turn; resolves with submission outcome and final text. */
  driveReview(pr: PullRequest, instructions: ReviewInstructions, signal: AbortSignal, context?: ReviewContext): Promise<{ submitted: boolean; text: string; skipped?: { scope: 'current'|'pr'; reason: string }; replies?: number }>
  /** Drive one chat turn; resolves with the reply text. */
  driveChat(pr: PullRequest, message: string, signal: AbortSignal, context: BotContext): Promise<string>
  /** Dispose every live PR agent. */
  dispose(): Promise<void>
}

/** One comment event from either comment source. */
interface CommentEvent {
  id: number
  body: string
  user: { login: string; type: string }
  /** GitHub `author_association` of the comment author. */
  authorAssociation: string
  createdAt: Date
  /** Source of the comment: issue thread or review thread. */
  replyMode: 'issue' | 'review'
  reviewCommentId: number
}

/** Runtime dependencies of one account poller. */
export interface AccountPollerDeps {
  accountName: string
  account: ResolvedAccountConfig
  client: GitHubClient
  tokenSource: TokenSource
  store: CursorStore
  driver: ReviewDriver
  logger: PollLogger
}

/** Poll loop and lifecycle for one configured GitHub account. */
export class AccountPoller {
  private readonly abortController = new AbortController()
  private running = false
  private started = false
  private disposed = false
  private disposal: Promise<void> | undefined
  private timer: ReturnType<typeof setInterval> | undefined
  /** The actual executing tick; skipped interval callbacks never replace it. */
  private currentTick: Promise<void> | undefined
  /** Draft PRs already logged as skipped, so the line is emitted once per unchanged PR. Bounded. */
  private readonly skippedDrafts = new Map<string, true>

  /**
   * @param deps - runtime dependencies.
   */
  constructor(private readonly deps: AccountPollerDeps) {}

  /** Logger shorthand. */
  private get logger(): PollLogger {
    return this.deps.logger
  }

  async outcomes(sessionIds: readonly string[]): Promise<ReviewOutcomes> {
    const state = await this.deps.store.load()
    const items = sessionIds.flatMap(sessionId => {
      const parsed = parseReviewerSessionKey(sessionId)
      if (!parsed || parsed.account !== this.deps.accountName) return []
      const entry = state.prs[`${parsed.repository}#${parsed.number}`]
      if (!entry) return [{ sessionId, state: 'uncertain' as const }]
      const status: import('./repository-catalog-contract.ts').ReviewOutcomeState = entry.status === 'skipped'
        ? (entry.skipScope === 'pr' ? 'paused' : 'skipped')
        : entry.status === 'reviewed' ? 'reviewed'
        : entry.status === 'reviewing' ? 'reviewing' : entry.lastFailedAt ? 'failed' : 'uncertain'
      return [{ sessionId, state: status, ...(entry.skipReason ? { reason: entry.skipReason } : {}), ...(entry.updatedAt ? { updatedAt: entry.updatedAt } : {}) }]
    })
    return { items }
  }

  /**
   * Start the poll loop: one immediate poll, then every
   * `pollIntervalMs`. Ticks skip while the previous poll still runs.
   */
  start(): void {
    if (this.started || this.disposed) return
    this.started = true
    this.launchTick()
    this.timer = setInterval(() => { this.launchTick() }, this.deps.account.pollIntervalMs)
    this.timer.unref()
  }

  /** Stop scheduling, cancel agent work, and wait for the active tick to settle. */
  dispose(): Promise<void> {
    if (this.disposal !== undefined) return this.disposal
    this.disposed = true
    if (this.timer !== undefined) clearInterval(this.timer)
    this.timer = undefined
    this.abortController.abort()
    const tick = this.currentTick
    this.disposal = Promise.all([
      this.deps.driver.dispose(),
      tick ?? Promise.resolve(),
    ]).then(() => {})
    return this.disposal
  }

  /** Start one tick unless another is active or disposal has begun. */
  private launchTick(): void {
    if (this.disposed || this.currentTick !== undefined) return
    const tick = this.safeTick()
    this.currentTick = tick
    void tick.finally(() => {
      if (this.currentTick === tick) this.currentTick = undefined
    })
  }

  /** One tick that never rejects into the timer. */
  private async safeTick(): Promise<void> {
    if (this.running) return
    this.running = true
    try {
      await this.pollOnce(this.abortController.signal)
    } catch (error) {
      this.logger.warn(`github poll failed account=${this.deps.accountName}: ${String(error)}`)
    } finally {
      this.running = false
    }
  }

  /** One full poll pass over every configured repository. */
  async pollOnce(signal: AbortSignal): Promise<void> {
    const state = await this.deps.store.load()
    for (const repoName of this.deps.account.repositories) {
      if (signal.aborted) return
      const repo = parseRepository(repoName)
      if (repo === undefined) {
        this.logger.warn(`skipping invalid github repo account=${this.deps.accountName} repo=${repoName}`)
        continue
      }
      let prs: PullRequest[]
      try {
        prs = await this.deps.client.listOpenPullRequests(repo, signal)
      } catch (error) {
        if (this.noteRateLimited(repoName, error)) return
        this.logger.warn(`list github pull requests failed account=${this.deps.accountName} repo=${repoName}: ${String(error)}`)
        continue
      }
      this.logger.debug(`listed github pull requests account=${this.deps.accountName} repo=${repoName} count=${prs.length}`)
      for (const pr of prs) {
        if (signal.aborted) return
        if (pr.draft) {
          const skipKey = `${fullName(pr.base.repo)}#${pr.number}@${shortSHA(pr.head.sha)}:draft`
          if (this.noteSkippedDraft(skipKey)) {
            this.logger.debug(`skipping draft github pr repo=${fullName(pr.base.repo)} number=${pr.number} head=${shortSHA(pr.head.sha)}`)
          }
          continue
        }
        // Phase 1: new commits trigger a review, unless a recent failure is still backing off.
        if (shouldProcessCursor(state, pr)) {
          const entry = state.prs[cursorKey(pr)]
          if (reviewBackoffActive(entry, pr, new Date(), this.deps.account.pollIntervalMs)) {
            this.logger.debug(
              `github review backing off repo=${fullName(pr.base.repo)} number=${pr.number} head=${shortSHA(pr.head.sha)} failures=${entry?.failCount ?? 0}`,
            )
          } else {
            if (entry?.skipScope === 'current') {
              clearSkip(state, pr)
              await this.deps.store.save(state)
            }
            await this.executeReview(state, pr, signal, false)
          }
          continue
        }
        // Phase 2: comment commands on already-processed PRs.
        try {
          await this.pollComments(state, pr, signal)
        } catch (error) {
          if (this.noteRateLimited(repoName, error)) return
          this.logger.warn(`github comment poll failed repo=${fullName(pr.base.repo)} number=${pr.number}: ${String(error)}`)
        }
      }
    }
  }

  /** Log and report whether the error is a rate limit, in which case the tick stops early. */
  private noteRateLimited(repoName: string, error: unknown): boolean {
    if (!(error instanceof GitHubRateLimitError)) return false
    const retry = error.retryAfterSeconds === undefined ? '' : ` retry_after_s=${error.retryAfterSeconds}`
    this.logger.warn(`github rate limited account=${this.deps.accountName} repo=${repoName}${retry}; skipping rest of tick`)
    return true
  }

  /** Record a skipped draft key; returns false when the key was already logged. Bounded to 500 keys. */
  private noteSkippedDraft(key: string): boolean {
    if (this.skippedDrafts.has(key)) return false
    if (this.skippedDrafts.size >= 500) {
      const oldest = this.skippedDrafts.keys().next().value
      if (oldest !== undefined) this.skippedDrafts.delete(oldest)
    }
    this.skippedDrafts.set(key, true)
    return true
  }

  /**
   * Fall back only when the file is missing. A transient read error leaves
   * the cursor untouched so the next tick can retry the repository file.
   */
  private async reviewInstructions(
    pr: PullRequest,
    signal: AbortSignal,
  ): Promise<ReviewInstructions | undefined> {
    try {
      const outcome = await this.deps.client.reviewInstructions(pr, signal)
      if (outcome.ok && outcome.instructions !== undefined && outcome.instructions.text.trim() !== '') return outcome.instructions
    } catch (error) {
      this.logger.warn(`read github review instructions failed repo=${fullName(pr.base.repo)} number=${pr.number} head=${shortSHA(pr.head.sha)}: ${String(error)}`)
      return undefined
    }
    const fallback = this.deps.account.review.defaultInstructions.trim()
    return fallback
      ? { text: fallback, source: `config:github-reviewer.${this.deps.accountName}.review.defaultInstructions` }
      : { text: DEFAULT_REVIEW_INSTRUCTIONS, source: 'built-in:default-review-instructions' }
  }

  /**
   * Run one review for a PR and advance the cursor. A submitted COMMENT
   * review marks the PR reviewed; legacy missing-instructions entries are
   * migrated by the built-in fallback. Failures are recorded with backoff
   * state so the next ticks retry with increasing delay. Transient
   * instruction-read errors leave the cursor untouched.
   */
  private async executeReview(state: CursorState, pr: PullRequest, signal: AbortSignal, manual: boolean): Promise<void> {
    const instructions = await this.reviewInstructions(pr, signal)
    if (instructions === undefined || signal.aborted) return
    const discussionClient = this.deps.client.discussion(pr, signal)
    let discussion: import('./github/discussion.ts').DiscussionSnapshot
    try { discussion = await discussionClient.snapshot() } catch (error) {
      this.logger.warn(`github discussion read failed repo=${fullName(pr.base.repo)} number=${pr.number}: ${String(error)}`)
      return
    }
    const context: ReviewContext = {
      manual, discussion, resultLimit: this.deps.account.review.toolResultLimit,
      assertHead: abort => this.deps.client.assertReviewHead(pr, abort),
      reply: async (threadId, body, abort) => {
        const thread = await discussionClient.readThread(threadId)
        if (thread.isResolved || thread.isOutdated) throw new Error('thread is resolved or outdated')
        await this.deps.client.createReviewCommentReply(pr.base.repo, pr.number, thread.rootCommentId, body, abort)
      },
    }
    // Persist the in-review marker before driving the turn: a live process
    // never observes it mid-review (ticks are serialized), so finding
    // `reviewing` after a restart means the last review was interrupted and
    // must be continued (the PR's persisted session resumes the remaining work).
    markReviewing(state, pr, new Date())
    await this.deps.store.save(state)
    let outcome: { submitted: boolean; text: string; skipped?: { scope: 'current' | 'pr'; reason: string }; replies?: number }
    try {
      this.logger.info(
        `starting github review repo=${fullName(pr.base.repo)} number=${pr.number} head=${shortSHA(pr.head.sha)}`
        + ` instructions_source=${instructions.source}`,
      )
      outcome = await this.deps.driver.driveReview(pr, instructions, signal, context)
    } catch (error) {
      this.logger.warn(`github review failed repo=${fullName(pr.base.repo)} number=${pr.number} head=${shortSHA(pr.head.sha)}: ${String(error)}`)
      markReviewFailure(state, pr, new Date())
      await this.deps.store.save(state)
      return
    }
    this.logger.debug(
      `github review handler finished repo=${fullName(pr.base.repo)} number=${pr.number} head=${shortSHA(pr.head.sha)}`
      + ` text_len=${outcome.text.length} submitted=${outcome.submitted}`,
    )
    if (outcome.skipped) {
      markSkipped(state, pr, outcome.skipped.scope, outcome.skipped.reason, new Date())
      await this.deps.store.save(state)
      return
    }
    if (!outcome.submitted && (outcome.replies ?? 0) === 0) {
      this.logger.warn(`github review completed without COMMENT submission repo=${fullName(pr.base.repo)} number=${pr.number} head=${shortSHA(pr.head.sha)}`)
      markReviewFailure(state, pr, new Date())
      await this.deps.store.save(state)
      return
    }
    markCursor(state, pr, CURSOR_STATUS_REVIEWED, new Date())
    await this.deps.store.save(state)
    this.logger.info(`github review submitted repo=${fullName(pr.base.repo)} number=${pr.number} head=${shortSHA(pr.head.sha)}`)
  }

  /** Poll issue and review comments for bot commands since the last check. */
  private async pollComments(state: CursorState, pr: PullRequest, signal: AbortSignal): Promise<void> {
    const entry = state.prs[cursorKey(pr)]
    const since = commentCheckSince(entry)

    const issueComments = await this.deps.client.listIssueComments(pr.base.repo, pr.number, since, signal)
    const reviewComments = await this.deps.client.listReviewComments(pr.base.repo, pr.number, since, signal)

    const events: CommentEvent[] = []
    for (const comment of issueComments) {
      if (comment.user.type.toLowerCase() === 'bot') continue
      events.push({
        id: comment.id,
        body: comment.body,
        user: comment.user,
        authorAssociation: comment.authorAssociation,
        createdAt: comment.createdAt,
        replyMode: 'issue',
        reviewCommentId: 0,
      })
    }
    for (const comment of reviewComments) {
      if (comment.user.type.toLowerCase() === 'bot') continue
      events.push({
        id: comment.id,
        body: comment.body,
        user: comment.user,
        authorAssociation: comment.authorAssociation,
        createdAt: comment.createdAt,
        replyMode: 'review',
        // GitHub accepts replies only against the thread's top-level comment.
        reviewCommentId: comment.inReplyTo > 0 ? comment.inReplyTo : comment.id,
      })
    }
    events.sort((left, right) => left.createdAt.getTime() - right.createdAt.getTime())

    if (events.length === 0) {
      markCommentCheck(state, pr, new Date())
      await this.deps.store.save(state)
      return
    }

    this.logger.debug(`found github pr comments repo=${fullName(pr.base.repo)} number=${pr.number} count=${events.length} since=${since?.toISOString() ?? ''}`)

    // GitHub's `since` is inclusive and second-granular, so boundary comments
    // (and edited older comments) reappear; the cursor's processed-id set
    // dedupes them across ticks. Issue and review comment ids live in
    // separate id spaces, so the key is scoped by source.
    const processed = new Set(entry?.processedCommentIds ?? [])
    for (const event of events) {
      if (signal.aborted) return
      const dedupeKey = `${event.replyMode}:${event.id}`
      if (processed.has(dedupeKey)) continue
      const command = parseCommentCommand(event.body)
      const allowed = this.isCommandAuthorAllowed(event)
      // Fetch once per authorized command, including earlier replies in this batch.
      // Do this before marking it processed: a failed read has no side effects and can retry.
      const chat: BotContext | undefined = allowed && command.type === 'bot' ? {
        discussion: await this.deps.client.discussion(pr, signal).snapshot(),
        resultLimit: this.deps.account.review.toolResultLimit,
        trigger: { kind: event.replyMode, commentId: event.id },
      } : undefined
      if (signal.aborted) return
      recordProcessedComment(state, pr, dedupeKey)
      processed.add(dedupeKey)
      if (!allowed) {
        if (command.type !== 'none') {
          this.logger.debug(
            `ignoring github comment command from unauthorized author repo=${fullName(pr.base.repo)} number=${pr.number}`
            + ` comment_id=${event.id} user=${event.user.login} association=${event.authorAssociation}`,
          )
        }
      } else {
        switch (command.type) {
          case 'review': {
            this.logger.info(`github re-review triggered by comment repo=${fullName(pr.base.repo)} number=${pr.number} comment_id=${event.id} user=${event.user.login}`)
            clearSkip(state, pr)
            await this.deps.store.save(state)
            await this.executeReview(state, pr, signal, true)
            break
          }
          case 'bot': {
            this.logger.info(`github bot chat triggered by comment repo=${fullName(pr.base.repo)} number=${pr.number} comment_id=${event.id} user=${event.user.login}`)
            try {
              if (chat) await this.handleBotChat(pr, command.message, event, signal, chat)
            } catch (error) {
              this.logger.warn(`github bot chat failed repo=${fullName(pr.base.repo)} number=${pr.number} comment_id=${event.id}: ${String(error)}`)
            }
            break
          }
          case 'none':
            break
        }
      }
      // Advance the comment boundary after every event so a mid-batch failure
      // never replays events that were already answered.
      if (!Number.isNaN(event.createdAt.getTime())) {
        markCommentCheck(state, pr, event.createdAt)
        await this.deps.store.save(state)
      }
    }
  }

  /** Whether the comment author's association may trigger `/review` and `/bot` commands. */
  private isCommandAuthorAllowed(event: CommentEvent): boolean {
    const allowed = this.deps.account.review.commandAuthorAssociations
    if (allowed.includes('*')) return true
    return allowed.includes(event.authorAssociation.toUpperCase())
  }

  /** Answer one `/bot` comment and post the reply back to the right thread. */
  private async handleBotChat(pr: PullRequest, message: string, event: CommentEvent, signal: AbortSignal, context: BotContext): Promise<void> {
    const sanitizedMessage = sanitizeReviewPromptText(message)
    const reply = await this.deps.driver.driveChat(pr, sanitizedMessage, signal, context)
    if (!reply.trim() || signal.aborted) return
    if (event.replyMode === 'review' && event.reviewCommentId > 0) {
      await this.deps.client.createReviewCommentReply(pr.base.repo, pr.number, event.reviewCommentId, reply, signal)
    } else {
      await this.deps.client.createIssueComment(pr.base.repo, pr.number, reply, signal)
    }
  }
}
