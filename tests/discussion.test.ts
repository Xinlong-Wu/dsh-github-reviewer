import { describe, expect, it } from 'vitest'
import { DiscussionReader, discussionPages } from '../src/github/discussion.ts'
import type { PullRequest } from '../src/github/model.ts'

const pr = { number: 42, title: 't', body: '', htmlUrl: 'u', draft: false, changedFiles: 1, additions: 1, deletions: 0,
  head: { sha: 'head', ref: 'feature', repo: { owner: 'fork', name: 'repo' } },
  base: { sha: 'base', ref: 'main', repo: { owner: 'owner', name: 'repo' } } } satisfies PullRequest

const threadPayload = (resolved = false) => ({ id: 'PRRT_1', path: 'a.ts', line: 4, isResolved: resolved, isOutdated: false,
  comments: { nodes: [{ fullDatabaseId: 9, author: { login: 'alice' }, body: 'old', replyTo: null }], pageInfo: { hasNextPage: false, endCursor: null } } })

describe('discussion reader', () => {
  it('reads bounded issue/review pages and resolves a top-level thread id', async () => {
    const reader = new DiscussionReader(pr,
      async (resource) => resource === 'comments' ? [{ id: 1, user: { login: 'alice' }, body: 'top' }] : [{ id: 2, user: { login: 'bob' }, body: 'review', state: 'COMMENTED' }],
      async () => ({ data: { repository: { pullRequest: { number: 42, headRefOid: 'head', state: 'OPEN', isDraft: false,
        repository: { nameWithOwner: 'owner/repo' }, reviewThreads: { nodes: [threadPayload()], pageInfo: { hasNextPage: false, endCursor: null } } } } } }),
    )
    const snapshot = await reader.snapshot()
    expect(snapshot.comments[0].body).toBe('top')
    expect(snapshot.reviews[0].body).toBe('review')
    expect(snapshot.threads[0].rootCommentId).toBe(9)
    expect(discussionPages(snapshot, 'get_review_comments', 100000)[0]).toContain('PRRT_1')
  })

  it('fails closed when the PR head changed while reading', async () => {
    const reader = new DiscussionReader(pr, async () => [], async () => ({ data: { repository: { pullRequest: {
      number: 42, headRefOid: 'other', state: 'OPEN', isDraft: false, repository: { nameWithOwner: 'owner/repo' },
      reviewThreads: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
    } } } }))
    await expect(reader.snapshot()).rejects.toThrow('PR changed')
  })
})
