import { describe, expect, it, vi } from 'vitest'
import { tmpdir } from 'node:os'
import { deriveGroups, visibleSessionIds } from '@deepseek-ai/dsh-client-ui-workspace/src/client/tree.ts'
import { parseReviewerSessionKey } from '../src/session-key.ts'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { ToolCallId, LlmAdapter, createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { AgentRunner } from '../src/agent-runner.ts'
import { AccountPoller } from '../src/poller.ts'
import { GitHubClient } from '../src/github/client.ts'
import { emptyCursorState } from '../src/github/cursor.ts'
import { DEFAULT_REVIEW_INSTRUCTIONS } from '../src/default-instructions.ts'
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
async function composeSpine(fetchImpl: typeof fetch = async () => { throw new Error('Unexpected GitHub request') }) {
  const ctx = new Context()
  try {
    await mountAgentLoopTestDependencies(ctx)
    await mountAgentLoopTestHarness(ctx)
    const call = vi.fn<McpHost['call']>().mockResolvedValue({ content: 'ok', isError: false })
    const close = vi.fn(async () => {})
    const tokenSource = { token: async () => 'tok' }
    const runner = new AgentRunner({
      accountName: account.name,
      account,
      client: new GitHubClient(account.baseUrl, tokenSource, fetchImpl),
      agents: ctx.agents,
      sessions: ctx.sessions,
      agentDefaultModel: { currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-chat' }) },
      tokenSource,
      logger: silentLogger(),
      hostFactory: async () => ({ listTools: async () => rawTools, call, close }),
    })
    const dispose = async () => {
      try { await runner.dispose() } finally { await ctx.fiber.dispose() }
    }
    return { ctx, runner, call, close, dispose }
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
  it('refreshes discussion for each direct WebUI follow-up without granting review permissions', async () => {
    let revision = 0
    let snapshots = 0
    const { ctx, runner, call, close, dispose } = await composeSpine(async input => {
      const path = new URL(String(input)).pathname
      if (path === '/repos/owner/repo/pulls/42') return Response.json({
        ...pr, state: 'open', base: { ...pr.base, repo: { full_name: 'owner/repo' } },
        head: { ...pr.head, repo: { full_name: 'forker/repo' }, sha: `new-${++revision}` },
      })
      if (path.endsWith('/comments') || path.endsWith('/reviews')) return Response.json([])
      if (path !== '/graphql') throw new Error(`Unexpected request: ${path}`)
      snapshots++
      const pageInfo = { hasNextPage: false, endCursor: null }
      return Response.json({ data: { repository: { pullRequest: {
        number: 42, headRefOid: `new-${revision}`, state: 'OPEN', isDraft: false, repository: { nameWithOwner: 'owner/repo' },
        reviewThreads: { pageInfo, nodes: [{ id: 'T', path: 'x.ts', line: 1, isResolved: false, isOutdated: false,
          comments: { pageInfo, nodes: [{ fullDatabaseId: 1, author: null, body: `thread-${revision}`, replyTo: null }] } }] },
      } } } })
    })
    try {
      const seen: GenerateOptions[] = []
      const tool = (id: string, name: string, args: object) => () => [
        ...toolCallChunks(0, id, name, JSON.stringify(args)), ...finish('tool-calls'),
      ]
      const target = { owner: 'owner', repo: 'repo', pullNumber: 42 }
      const read = (id: string, pullNumber = 42) => tool(id, 'mcp_github_pull_request_read', {
        ...target, pullNumber, method: 'get_review_comments', after: '', page: 1, perPage: 100,
      })
      const stop = () => [...textChunks(0, 'Done.'), ...finish('stop')]
      ctx.llm.registerAdapter(['deepseek'], new ScriptedAdapter([
        stop, read('first'), read('again'), read('wrong', 43),
        tool('write', 'mcp_github_pull_request_review_write', { ...target, method: 'create' }),
        tool('skip', 'skip_review', { scope: 'pr', reason: 'stop' }),
        tool('reply', 'reply_review_thread', { threadId: 'T', body: 'blocked' }), stop,
        read('later'), tool('file', 'mcp_github_get_file_contents', { owner: 'forker', repo: 'repo', path: 'x.ts' }), stop,
      ], options => seen.push(options)))
      await runner.driveReview(pr, { text: 'Review.', source: 'test' }, new AbortController().signal)
      const [session] = ctx.sessions.list()
      const agent = ctx.agents.get(session.id)!
      const follow = async () => {
        const start = session.seq
        agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Read the threads' }] }))
        await agent.whenIdle()
        return (await session.readEvents(start)).flatMap(e => e.type === 'tool/result' ? [e.data.message] : [])
      }
      const before = close.mock.calls.length
      const first = await follow()
      expect(first.map(m => !!m.isError)).toEqual([false, false, true, true, true, true])
      expect(first[0].content[0]).toMatchObject({ text: expect.stringContaining('thread-1') })
      expect(seen[1].messages.filter(m => m.role === 'system').at(-1)?.content).toContainEqual({
        type: 'text', text: expect.stringContaining('read-only follow-up'),
      })
      expect(call).not.toHaveBeenCalled()
      expect(close).toHaveBeenCalledTimes(before)
      const second = await follow()
      expect(second[0].content[0]).toMatchObject({ text: expect.stringContaining('thread-2') })
      expect(second[1].content[0]).toMatchObject({ text: 'ok' })
      expect(snapshots).toBe(2)
      expect(revision).toBe(2)
      expect(call).toHaveBeenCalledExactlyOnceWith('get_file_contents', expect.objectContaining({ sha: 'new-2' }), expect.any(AbortSignal))
      expect(close).toHaveBeenCalledTimes(before + 1)
    } finally { await dispose() }
  })

  it('records one native instruction injection per review, refreshes its source and never injects into /bot', async () => {
    const { ctx, runner, dispose } = await composeSpine()
    const signal = new AbortController().signal
    const tokenSource = { token: async () => 'test' }
    const seen: GenerateOptions[] = []
    const repository = 'owner/repo@main:.github/review_instructions.md'
    const configured = 'config:github-reviewer.reviewer.review.defaultInstructions'
    const builtin = 'built-in:default-review-instructions'
    const cases = [
      { file: 'Check {{literal}} and ${{ github.sha }}.', fallback: 'unused', source: repository },
      { file: 'Updated guidelines', fallback: 'unused', source: repository },
      { file: null, fallback: 'Configured {{example}}', source: configured },
      { file: ' \n\t', fallback: 'Fallback for empty files', source: configured },
      { file: null, fallback: '', source: builtin },
      { file: '', fallback: '', source: builtin },
    ]
    const config = { ...account, review: { ...account.review } }
    let index = 0
    const refs: string[] = []
    const client = new GitHubClient('https://api.github.com', tokenSource, async input => {
      const url = new URL(String(input))
      const sha = `head-${index}`
      if (url.pathname === '/repos/owner/repo/pulls') return Response.json([{
        ...pr, head: { ...pr.head, sha }, base: { ...pr.base, repo: { full_name: 'owner/repo' } },
      }])
      if (url.pathname === '/repos/owner/repo/contents/.github/review_instructions.md') {
        refs.push(url.searchParams.get('ref')!)
        const { file } = cases[index]
        return file === null ? new Response('', { status: 404 })
          : Response.json({ type: 'file', encoding: 'base64', content: Buffer.from(file).toString('base64') })
      }
      if (url.pathname === '/graphql') return Response.json({ data: { repository: { pullRequest: {
        number: pr.number, headRefOid: sha, state: 'OPEN', isDraft: false, repository: { nameWithOwner: 'owner/repo' },
        reviewThreads: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
      } } } })
      if (url.pathname.endsWith('/comments') || url.pathname.endsWith('/reviews')) return Response.json([])
      throw new Error(`Unexpected request: ${url.pathname}`)
    })
    let cursor = emptyCursorState()
    const poller = new AccountPoller({ accountName: config.name, account: config, client, driver: runner, tokenSource,
      store: { load: async () => cursor, save: async state => { cursor = state } }, logger: silentLogger() })
    try {
      const stop = () => [...textChunks(0, 'Done.'), ...finish('stop')]
      ctx.llm.registerAdapter(['deepseek'], new ScriptedAdapter(Array(cases.length + 1).fill(stop), options => seen.push(options)))
      for (const c of cases) {
        config.review.defaultInstructions = c.fallback
        await poller.pollOnce(signal)
        expect(seen).toHaveLength(index + 1)
        const messages = seen[index].messages
        const injected = messages.filter(m => m.source.kind === 'github-reviewer')
        expect(injected).toHaveLength(index + 1)
        const latest = injected.at(-1)!
        expect(latest.source).toMatchObject({ form: 'instructions', source: c.source })
        const expected = c.file?.trim() || c.fallback || DEFAULT_REVIEW_INSTRUCTIONS
        expect(latest.content[0]).toMatchObject({ type: 'text', text: expect.stringContaining(expected) })
        const ordinary = messages.filter(m => m.source.kind === 'user').at(-1)!
        expect(messages.indexOf(latest)).toBeLessThan(messages.indexOf(ordinary))
        expect(JSON.stringify(ordinary.content)).not.toContain(c.source)
        expect(JSON.stringify(messages)).not.toContain('unused')
        index++
      }
      expect(refs).toEqual(['main', 'main', 'main', 'base-sha', 'main', 'main', 'base-sha', 'main'])
      await runner.driveChat(pr, 'Explain the result', signal)
      expect(ctx.sessions.list()).toHaveLength(1)
      const log = await ctx.sessions.list()[0].readEvents()
      const records = log.flatMap(e => e.type === 'user/message' && e.data.source.kind === 'github-reviewer' ? [e.data] : [])
      expect(records.map(m => m.source)).toMatchObject(cases.map(c => ({ kind: 'github-reviewer', form: 'instructions', source: c.source })))
      expect(records.map(m => m.id)).toEqual(seen.at(-1)!.messages.filter(m => m.source.kind === 'github-reviewer').map(m => m.id))
    } finally { await poller.dispose(); await dispose() }
  })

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

      // The review policy reached the model as a separate durable context.
      expect(seen).toHaveLength(2)
      const first = seen[0].messages[0]
      expect(first.role).toBe('system')
      const prompt = first.content.filter(block => block.type === 'text').map(block => block.text).join('')
      expect(prompt).toContain('Trust boundary')
      expect(prompt).not.toContain('Check security first.')
      const instructionMessage = seen[0].messages.find(message => message.source.kind === 'github-reviewer')
      expect(instructionMessage?.role).toBe('user')
      expect(instructionMessage?.source).toMatchObject({ kind: 'github-reviewer', form: 'instructions', source: 'owner/repo@main' })
      expect(instructionMessage?.content[0]).toMatchObject({ type: 'text', text: expect.stringContaining('Check security first.') })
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
