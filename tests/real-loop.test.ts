import { describe, expect, it, vi } from 'vitest'
import { tmpdir } from 'node:os'
import { deriveGroups, visibleSessionIds } from '@deepseek-ai/dsh-client-ui-workspace/src/client/tree.ts'
import { parseReviewerSessionKey } from '../src/session-key.ts'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { ToolCallId, LlmAdapter } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { AgentRunner } from '../src/agent-runner.ts'
import type { ResolvedAccountConfig } from '../src/config.ts'
import type { McpHost, RawMcpTool } from '../src/github/mcp-host.ts'
import type { PullRequest } from '../src/github/model.ts'
import { silentLogger } from '../src/logger.ts'

const pr: PullRequest = {
  number: 42,
  title: 't',
  body: '',
  htmlUrl: 'u',
  draft: false,
  changedFiles: 3,
  additions: 10,
  deletions: 2,
  head: { sha: 'head-sha', ref: 'feature', repo: { owner: 'forker', name: 'repo' } },
  base: { sha: 'base-sha', ref: 'main', repo: { owner: 'owner', name: 'repo' } },
}

const account: ResolvedAccountConfig = {
  name: 'reviewer',
  uiSettings: false,
  appId: '1',
  installationId: '2',
  privateKeyPath: '/unused.pem',
  personalAccessToken: '',
  baseUrl: 'https://api.github.com',
  webUrl: 'https://github.com',
  pollIntervalMs: 120_000,
  repositories: ['owner/repo'],
  workspaceDir: tmpdir(),
  showInWorkspace: false,
  workspaceTitle: 'GithubReviewer',
  review: { maxToolCalls: 30, toolTimeoutMs: 5000, toolResultLimit: 60000, timeoutMs: 60_000, defaultInstructions: '', commandAuthorAssociations: ['OWNER'], models: [] },
  mcp: { command: 'github-mcp-server', args: ['stdio'], env: {}, cwd: '' },
}

const rawTools: RawMcpTool[] = [
  { name: 'mcp_github_pull_request_read', description: 'read', inputSchema: { type: 'object', properties: {} } },
  { name: 'mcp_github_get_file_contents', description: 'file', inputSchema: { type: 'object', properties: {} } },
  { name: 'mcp_github_pull_request_review_write', description: 'write', inputSchema: { type: 'object', properties: {} } },
  { name: 'mcp_github_add_comment_to_pending_review', description: 'comment', inputSchema: { type: 'object', properties: {} } },
]

const toolCallChunks = (index: number, id: string, name: string, argumentsText: string): StreamChunk[] => [
  { type: 'block-start', index, blockType: 'tool-call' },
  { type: 'tool-call-delta', index, id: ToolCallId(id), name, argumentsDelta: argumentsText },
  { type: 'block-end', index, block: { type: 'tool-call', id: ToolCallId(id), name, arguments: argumentsText } },
]

const textChunks = (index: number, value: string): StreamChunk[] => [
  { type: 'block-start', index, blockType: 'text' },
  { type: 'text-delta', index, text: value },
  { type: 'block-end', index, block: { type: 'text', text: value } },
]

/** Adapters emit usage before the terminal finish. */
const finish = (kind: 'stop' | 'tool-calls'): StreamChunk[] => [
  { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } },
  { type: 'finish', reason: { kind } },
]

function streamOf(chunks: StreamChunk[]): AsyncIterable<StreamChunk> {
  return {
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) yield chunk
    },
  }
}

/** The testkit mounts production services; only the model and GitHub transport are scripted. */
async function composeSpine() {
  const ctx = new Context()
  try {
    await mountAgentLoopTestDependencies(ctx)
    await mountAgentLoopTestHarness(ctx)
    const call = vi.fn<McpHost['call']>().mockResolvedValue({ content: 'ok', isError: false })
    const runner = new AgentRunner({
      accountName: account.name,
      account,
      agents: ctx.agents,
      sessions: ctx.sessions,
      agentDefaultModel: { currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-chat' }) },
      tokenSource: { token: async () => 'tok' },
      logger: silentLogger(),
      hostFactory: async () => ({ listTools: async () => rawTools, call, close: async () => {} }),
    })
    const dispose = async () => {
      try { await runner.dispose() } finally { await ctx.fiber.dispose() }
    }
    return { ctx, runner, call, dispose }
  } catch (error) {
    await ctx.fiber.dispose()
    throw error
  }
}

/** A real `LlmAdapter` subclass playing scripted turns. */
class ScriptedAdapter extends LlmAdapter {
  constructor(
    private readonly turns: (() => StreamChunk[])[],
    private readonly onStream?: (options: GenerateOptions) => void,
  ) {
    super()
  }

  private index = 0

  override stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.onStream?.(options)
    const turn = this.turns[this.index++]
    if (turn === undefined) throw new Error('unexpected extra model step')
    return streamOf(turn())
  }
}

describe('AgentRunner against the real harness agent loop', () => {
  it('registers local tools before the first turn and binds decisions to each review, never chat', async () => {
    const { ctx, runner, call, dispose } = await composeSpine()
    const seen: GenerateOptions[] = []
    const tool = (id: string, name: string, args: object) => () => [
      ...toolCallChunks(0, id, name, JSON.stringify(args)), ...finish('tool-calls'),
    ]
    const read = (id: string, method: string) => tool(id, 'mcp_github_pull_request_read', { owner: 'owner', repo: 'repo', pullNumber: 42, method })
    const stop = () => [...textChunks(0, 'Done.'), ...finish('stop')]
    const reply = vi.fn(async () => {})
    const review = {
      manual: false, resultLimit: 60000, assertHead: vi.fn(async () => {}), reply,
      discussion: { comments: [], reviews: [], threads: [] },
    }
    const signal = new AbortController().signal
    const instructions = { text: 'Review the changes.', source: 'test' }
    try {
      ctx.llm.registerAdapter(['deepseek'], new ScriptedAdapter([
        read('diff-1', 'get_diff'), tool('skip', 'skip_review', { scope: 'current', reason: 'No new issues' }), stop,
        read('diff-2', 'get_files'), read('threads', 'get_review_comments'),
        tool('reply', 'reply_review_thread', { threadId: 'T1', body: 'New evidence' }), stop,
        tool('chat-skip', 'skip_review', { scope: 'pr', reason: 'stop' }),
        tool('chat-reply', 'reply_review_thread', { threadId: 'T1', body: 'extra' }), stop,
      ], options => seen.push(options)))
      const first = await runner.driveReview(pr, instructions, signal, review)
      expect(seen[0].tools?.map(t => t.name)).toEqual(expect.arrayContaining(['skip_review', 'reply_review_thread']))
      expect(first.skipped).toEqual({ scope: 'current', reason: 'No new issues' })
      expect(review.assertHead).toHaveBeenCalledOnce()
      const second = await runner.driveReview(pr, instructions, signal, {
        ...review, manual: true,
        discussion: { comments: [], reviews: [], threads: [{
          id: 'T1', rootCommentId: 17, path: 'a.ts', line: 4, isResolved: false, isOutdated: false,
          comments: [{ id: 17, author: 'alice', body: 'Prior discussion' }],
        }] },
      })
      expect(second).toMatchObject({ submitted: false, replies: 1 })
      expect(second.skipped).toBeUndefined()
      expect(reply).toHaveBeenCalledWith('T1', 'New evidence', expect.any(AbortSignal))
      const [session] = ctx.sessions.list()
      const start = session.seq
      await runner.driveChat(pr, 'What changed?', signal)
      const results = (await session.readEvents(start)).filter(event => event.type === 'tool/result')
      expect(results.map(event => event.data.message.isError)).toEqual([true, true])
      expect(reply).toHaveBeenCalledOnce()
      expect(call.mock.calls.map(([remote, args]) => [remote, args.method])).toEqual([
        ['pull_request_read', 'get_diff'], ['pull_request_read', 'get_files'],
      ])
    } finally { await dispose() }
  })

  it('drives a full review turn: complete system prompt, guarded tool, session log, submitted state', async () => {
    const { ctx, runner, call, dispose } = await composeSpine()
    try {
      const seen: GenerateOptions[] = []
      // A global tool the review agent must NOT see: the setup restricts the
      // agent scope to only the scoped GitHub tools.
      ctx.tools.register({
        name: 'fake_global_tool',
        description: 'a global tool the reviewer must not see',
        parameters: {},
        output: {
          schema: { type: 'object', properties: {}, additionalProperties: false },
          render: () => [{ type: 'text', text: 'nope' }],
        },
        execute: async () => ({ content: [{ type: 'text', text: 'nope' }] }),
      })
      ctx.llm.registerAdapter(['deepseek'], new ScriptedAdapter(
        [
          () => [
            ...toolCallChunks(0, 'c1', 'mcp_github_pull_request_review_write', JSON.stringify({ owner: 'owner', repo: 'repo', pullNumber: 42, method: 'submit_pending', event: 'COMMENT' })),
            ...finish('tool-calls'),
          ],
          () => [...textChunks(0, 'Reviewed.'), ...finish('stop')],
        ],
        options => seen.push(options),
      ))

      const outcome = await runner.driveReview(pr, { text: 'Check security first.', source: 'owner/repo@main' }, new AbortController().signal)

      // The complete review system prompt reached the model.
      expect(seen).toHaveLength(2)
      const first = seen[0].messages[0]
      expect(first.role).toBe('system')
      const prompt = first.content.filter(block => block.type === 'text').map(block => block.text).join('')
      expect(prompt).toContain('Check security first.')
      expect(prompt).toContain('Trust boundary')
      // The review user prompt was the turn's user message.
      expect(seen[0].messages.some(message => message.role === 'user'
        && message.content.some(block => block.type === 'text' && block.text.includes('<pull_request>')))).toBe(true)
      // The closed review world excludes all global tools.
      const requestTools = seen[0].tools?.map(tool => tool.name) ?? []
      expect(requestTools.sort()).toEqual([
        'mcp_github_add_comment_to_pending_review',
        'mcp_github_get_file_contents',
        'mcp_github_pull_request_read',
        'mcp_github_pull_request_review_write',
        'reply_review_thread',
        'skip_review',
      ])
      expect(requestTools).not.toContain('fake_global_tool')
      // The guarded write tool ran with validated arguments.
      expect(call).toHaveBeenCalledExactlyOnceWith('pull_request_review_write',
        { owner: 'owner', repo: 'repo', pullNumber: 42, method: 'submit_pending', event: 'COMMENT' }, expect.any(AbortSignal))
      // The guard observed the successful COMMENT submit.
      expect(outcome.submitted).toBe(true)
      expect(outcome.text).toBe('Reviewed.')
      // Check DSH's own workspace selectors, including while the PR is open.
      const { id, origin, cwd } = ctx.sessions.list()[0].header
      expect(cwd).toBe(account.workspaceDir)
      expect(origin).toBe('side')
      expect(parseReviewerSessionKey(id)).toMatchObject({ repository: 'owner/repo', number: '42' })
      const ordinary = SessionId('ordinary')
      const list = {
        ids: [id, ordinary], phase: 'ready', projectionsBySession: {},
        byId: {
          [id]: { id, origin, cwd, retainedBy: { mainView: 1 }, blank: false, running: false, updatedAt: 1, displayTitle: id },
          [ordinary]: { id: ordinary, cwd, retainedBy: {}, blank: false, running: false, updatedAt: 2, displayTitle: ordinary },
        },
      } as Parameters<typeof visibleSessionIds>[0]
      expect(visibleSessionIds(list, [], 'show')).toEqual([ordinary])
      const groups = deriveGroups(list, [], { pinnedSessionIds: [], archivedSessionIds: [], archivedFilter: 'default' }, new Map(), { expandedGroups: [''] })
      expect(groups.flatMap(group => group.sessions.map(row => row.id))).toEqual([ordinary])
      // The turn is in the real session log.
      const types = (await ctx.sessions.list()[0].readEvents()).map(event => event.type)
      expect(types).toContain('user/message')
      expect(types).toContain('assistant/message')
      expect(types).toContain('tool/call')
      expect(types).toContain('turn/end')
    } finally {
      await dispose()
    }
  })

  it('rejects a tool call targeting another PR through the real pipeline', async () => {
    const { ctx, runner, call, dispose } = await composeSpine()
    try {
      ctx.llm.registerAdapter(['deepseek'], new ScriptedAdapter([
        () => [
          ...toolCallChunks(0, 'c1', 'mcp_github_pull_request_read', JSON.stringify({ owner: 'owner', repo: 'repo', pullNumber: 43, method: 'get' })),
          ...finish('tool-calls'),
        ],
        () => [...textChunks(0, 'Stopped.'), ...finish('stop')],
      ]))

      const outcome = await runner.driveReview(pr, { text: 'trusted', source: 'x' }, new AbortController().signal)
      expect(outcome.submitted).toBe(false)
      expect(call).not.toHaveBeenCalled()
      // The tool result the model saw carries the guard's rejection.
      const session = ctx.sessions.list()[0]
      const toolResult = (await session.readEvents()).find(event => event.type === 'tool/result')
      expect(toolResult?.data.message.isError).toBe(true)
      expect(toolResult?.data.message.content).toContainEqual({ type: 'text', text: expect.stringContaining('must target current PR') })
    } finally {
      await dispose()
    }
  })

  it('reuses the review session for chat without permitting writes or replaying the previous reply', async () => {
    const { ctx, runner, call, dispose } = await composeSpine()
    try {
      ctx.llm.registerAdapter(['deepseek'], new ScriptedAdapter([
        () => [...textChunks(0, 'Original review.'), ...finish('stop')],
        () => [
          ...toolCallChunks(0, 'chat-write', 'mcp_github_pull_request_review_write', JSON.stringify({ owner: 'owner', repo: 'repo', pullNumber: 42, method: 'create' })),
          ...finish('tool-calls'),
        ],
        () => finish('stop'),
      ]))
      const signal = new AbortController().signal
      const review = await runner.driveReview(pr, { text: 'trusted', source: 'x' }, signal)
      expect(review.text).toBe('Original review.')
      const [session] = ctx.sessions.list()
      const start = session.seq
      expect(await runner.driveChat(pr, 'Please write a review.', signal)).toBe('')
      expect(ctx.sessions.list().map(entry => entry.id)).toEqual([session.id])
      expect(call).not.toHaveBeenCalled()
      const chatLog = await session.readEvents(start)
      expect(chatLog.find(event => event.type === 'tool/result')?.data.message.content).toContainEqual({
        type: 'text', text: expect.stringContaining('not available during /bot chat'),
      })
      expect(chatLog.find(event => event.type === 'turn/end')?.data.reason.kind).toBe('completed')
    } finally {
      await dispose()
    }
  })
})
