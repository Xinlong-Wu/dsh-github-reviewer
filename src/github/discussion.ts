import { z } from 'zod'
import { fullName, type PullRequest } from './model.ts'
import { sanitizeReviewPromptText } from './sanitizer.ts'

export interface DiscussionComment { id: number; author: string; body: string; state?: string }
export interface DiscussionThread {
  id: string
  rootCommentId: number
  path: string
  line: number | null
  isResolved: boolean
  isOutdated: boolean
  comments: DiscussionComment[]
}
export interface DiscussionSnapshot {
  comments: DiscussionComment[]
  reviews: DiscussionComment[]
  threads: DiscussionThread[]
}

/** Never derive a different credential destination from PR data or pagination links. */
export function graphEndpoint(base: string): URL {
  const url = new URL(base)
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) throw new Error('Invalid GitHub GraphQL origin')
  if (url.origin === 'https://api.github.com' && url.pathname === '/') return new URL('/graphql', url)
  if (/^\/api\/v3\/?$/.test(url.pathname)) return new URL('/api/graphql', url)
  throw new Error('Unsupported GitHub GraphQL base URL')
}

const positiveId = z.number().int().positive()
const author = z.object({ login: z.string() }).nullable()
const restPage = z.array(z.object({ id: positiveId, user: author, body: z.string().nullable(), state: z.string().optional() }))
const pageInfo = z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() })
const comments = z.object({
  nodes: z.array(z.object({
    fullDatabaseId: z.union([positiveId, z.string().regex(/^\d+$/).transform(Number).pipe(positiveId)]),
    author, body: z.string(), replyTo: z.object({ id: z.string() }).nullable(),
  })), pageInfo,
})
const thread = z.object({
  id: z.string().min(1), path: z.string(), line: z.number().nullable(), isResolved: z.boolean(), isOutdated: z.boolean(), comments,
})
const identity = z.object({ number: positiveId, headRefOid: z.string(), state: z.string(), isDraft: z.boolean(), repository: z.object({ nameWithOwner: z.string() }) })
const prFields = 'number headRefOid state isDraft repository { nameWithOwner }'
const threadFields = `id path line isResolved isOutdated comments(first: 20, after: $replyCursor) {
  nodes { fullDatabaseId author { login } body replyTo { id } } pageInfo { hasNextPage endCursor }
}`
const listQuery = `query($owner:String!, $repo:String!, $number:Int!, $after:String, $replyCursor:String) {
  repository(owner:$owner, name:$repo) { pullRequest(number:$number) { ${prFields}
    reviewThreads(first: 20, after:$after) { nodes { ${threadFields} } pageInfo { hasNextPage endCursor } }
  } }
}`
const oneQuery = `query($id:ID!, $replyCursor:String) {
  node(id:$id) { ... on PullRequestReviewThread { pullRequest { ${prFields} } ${threadFields} } }
}`
const oneResult = z.object({ node: thread.extend({ pullRequest: identity }) })
const listResult = z.object({ repository: z.object({ pullRequest: identity.extend({
  reviewThreads: z.object({ nodes: z.array(thread), pageInfo }),
}) }) })

function checkPR(pr: PullRequest, data: z.infer<typeof identity>) {
  if (data.number !== pr.number || data.repository.nameWithOwner.toLowerCase() !== fullName(pr.base.repo).toLowerCase()
    || data.headRefOid !== pr.head.sha || data.state !== 'OPEN' || data.isDraft) throw new Error('PR changed or no longer reviewable')
}

function next(info: z.infer<typeof pageInfo>): string | null {
  if (info.hasNextPage && !info.endCursor) throw new Error('Incomplete GitHub pagination')
  return info.hasNextPage ? info.endCursor : null
}

/** A bounded, all-or-error snapshot. A partial GraphQL response must never look like an empty discussion. */
export class DiscussionReader {
  private remaining = 100
  private characters = 0

  constructor(private readonly pr: PullRequest,
    private readonly rest: (resource: 'comments' | 'reviews', page: number) => Promise<unknown>,
    private readonly graphql: (query: string, variables: Record<string, unknown>) => Promise<unknown>) {}

  private async read(request: () => Promise<unknown>) {
    if (--this.remaining < 0) throw new Error('Review history exceeds page limit')
    const result = await request()
    this.characters += JSON.stringify(result)?.length ?? 0
    if (this.characters > 8_000_000) throw new Error('Review history exceeds size limit')
    return result
  }

  private async graph(query: string, variables: Record<string, unknown>) {
    const response = await this.read(() => this.graphql(query, variables))
    return z.object({ errors: z.array(z.unknown()).max(0).optional(), data: z.object({}).passthrough() }).parse(response).data
  }

  private async readRest(resource: 'comments' | 'reviews') {
    const result: DiscussionComment[] = []
    for (let page = 1; ; page++) {
      const rows = restPage.parse(await this.read(() => this.rest(resource, page)))
      for (const row of rows) result.push({ id: row.id, author: row.user?.login ?? '', body: row.body ?? '', state: row.state })
      if (rows.length < 100) return result
    }
  }

  private async one(id: string, replyCursor: string | null) {
    const { node } = oneResult.parse(await this.graph(oneQuery, { id, replyCursor }))
    checkPR(this.pr, node.pullRequest)
    if (node.id !== id) throw new Error('Unexpected thread identity')
    return node
  }

  private async complete(first: z.infer<typeof thread>): Promise<DiscussionThread> {
    const { comments: page, id, path, line, isResolved, isOutdated } = first
    const nodes = [...page.nodes]
    let cursor = next(page.pageInfo)
    while (cursor) {
      const more = await this.one(id, cursor)
      if (more.isResolved !== isResolved || more.isOutdated !== isOutdated) throw new Error('Review thread changed during read')
      nodes.push(...more.comments.nodes)
      cursor = next(more.comments.pageInfo)
    }
    const roots = nodes.filter(node => node.replyTo === null)
    if (roots.length !== 1) throw new Error('Missing or ambiguous top-level review comment')
    return { id, path, line, isResolved, isOutdated, rootCommentId: roots[0].fullDatabaseId,
      comments: nodes.map(node => ({ id: node.fullDatabaseId, author: node.author?.login ?? '', body: node.body })) }
  }

  async readThread(id: string) { return this.complete(await this.one(id, null)) }

  async snapshot(): Promise<DiscussionSnapshot> {
    const comments = await this.readRest('comments')
    const reviews = await this.readRest('reviews')
    const threads: DiscussionThread[] = []
    const { owner, name: repo } = this.pr.base.repo
    let after: string | null = null
    do {
      const data = await this.graph(listQuery, { owner, repo, number: this.pr.number, after, replyCursor: null })
      const { pullRequest } = listResult.parse(data).repository
      checkPR(this.pr, pullRequest)
      for (const row of pullRequest.reviewThreads.nodes) threads.push(await this.complete(row))
      after = next(pullRequest.reviewThreads.pageInfo)
    } while (after)
    return { comments, reviews, threads }
  }
}

export const historyMethods = ['get_comments', 'get_reviews', 'get_review_comments'] as const
export type HistoryMethod = typeof historyMethods[number]

/** Cache immutable, sanitized pages per turn. Split long bodies instead of silently dropping the tail. */
export function discussionPages(snapshot: DiscussionSnapshot, method: HistoryMethod, limit: number): string[] {
  const rows = method === 'get_review_comments'
    ? snapshot.threads.flatMap(({ comments, ...meta }) => comments.map(comment => ({ ...meta, threadId: meta.id, ...comment })))
    : method === 'get_reviews' ? snapshot.reviews : snapshot.comments
  const pages: string[] = []
  const budget = Math.min(limit, 16_000) - 150
  let page = ''
  for (const { body, ...meta } of rows) {
    const text = sanitizeReviewPromptText(body)
    const width = Math.floor((budget - JSON.stringify(meta).length - 100) / 6)
    if (width < 1) throw new Error('Tool result limit too small for review history')
    const parts = Math.max(1, Math.ceil(text.length / width))
    for (let i = 0; i < parts; i++) {
      const line = JSON.stringify({ ...meta, part: i + 1, parts, body: text.slice(i * width, (i + 1) * width) })
      if (page && page.length + line.length + 1 > budget) { pages.push(page); page = '' }
      page += `${line}\n`
    }
  }
  if (page || !pages.length) pages.push(page)
  return pages
}
