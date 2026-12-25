import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import type { KvTable } from '@deepseek-ai/dsh-storage-domain'
import { acquireCursorStore, cursorDomainSpec, cursorRowSchema, StorageDomainCursorStore } from '../src/cursor-store.ts'
import type { CursorStore } from '../src/cursor-store.ts'
import {
  CURSOR_STATUS_MISSING_INSTRUCTIONS,
  CURSOR_STATUS_REVIEWED,
  CURSOR_STATUS_REVIEWING,
  emptyCursorState,
  markCursor,
} from '../src/github/cursor.ts'
import type { CursorState } from '../src/github/cursor.ts'
import type { PullRequest } from '../src/github/model.ts'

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

/** An in-memory KvTable stand-in. */
function fakeTable(): KvTable<string, CursorState> & { records: Map<string, CursorState> } {
  const records = new Map<string, CursorState>()
  return {
    records,
    get: key => records.get(key),
    put: async (key, value) => { records.set(key, value) },
    delete: async key => records.delete(key),
    update: async (key, fn) => {
      const current = records.get(key)
      if (current === undefined) throw new Error('missing-key')
      const next = fn(current)
      records.set(key, next)
      return next
    },
    entries: () => records.entries(),
    keys: () => records.keys(),
    size: records.size,
  }
}

describe('cursorDomainSpec', () => {
  it('declares one table of per-account cursor records', () => {
    expect(cursorDomainSpec.name).toBe('dsh_github_reviewer')
    expect(cursorDomainSpec.version).toBe(0)
    expect(Object.keys(cursorDomainSpec.tables)).toEqual(['accounts'])
  })

  it('persisted schema accepts every cursor status, including reviewing', () => {
    // Regression: the reviewing status was added to the runtime but not to the
    // storage-domain schema, so an interrupted review persisted `reviewing` and
    // the next boot failed to parse the record.
    const ok = cursorRowSchema.safeParse({
      prs: { 'owner/repo#1': { headSHA: 'aaa', status: CURSOR_STATUS_REVIEWING } },
    })
    expect(ok.success).toBe(true)
    const okReviewed = cursorRowSchema.safeParse({
      prs: { 'owner/repo#1': { headSHA: 'aaa', status: CURSOR_STATUS_REVIEWED } },
    })
    expect(okReviewed.success).toBe(true)
    const bad = cursorRowSchema.safeParse({
      prs: { 'owner/repo#1': { headSHA: 'aaa', status: 'bogus' } },
    })
    expect(bad.success).toBe(false)
  })
})

describe('shared cursor domain on a real DomainFacility', () => {
  function medium(records: Record<string, unknown>, close: () => Promise<void>) {
    const ctx = new Context()
    const open = vi.fn(async () => ({
      loadAll: async () => ({ tables: { accounts: { ...records } }, global: null }),
      putRecord: async (_table: string, key: string, value: unknown) => { records[key] = value },
      close,
    }))
    ctx.provide('storage', { backend: { get: () => ({ kv: { open } }) } })
    return { facility: new DomainFacility(ctx, { backend: 'fixture' }), open }
  }

  it('concurrent accounts share the existing rows; a new acquire waits for the last close', async () => {
    const legacy = { prs: { 'owner/repo#1': { headSHA: 'already-reviewed', status: 'reviewed' } } }
    const records: Record<string, unknown> = { primary: legacy }
    let unblock!: () => void
    const closing = new Promise<void>(resolve => { unblock = resolve })
    const close = vi.fn(() => closing)
    const { facility, open } = medium(records, close)
    const [primary, other] = await Promise.all([acquireCursorStore(facility, 'primary'), acquireCursorStore(facility, 'other')])
    expect(open).toHaveBeenCalledTimes(1)
    expect(await primary.store.load()).toEqual(legacy)
    expect(await other.store.load()).toEqual({ prs: {} })
    await primary.release()
    await other.store.save({ prs: {} })
    expect(records).toEqual({ primary: legacy, other: { prs: {} } })
    expect(close).not.toHaveBeenCalled()
    const last = other.release()
    await vi.waitFor(() => expect(close).toHaveBeenCalledOnce())
    const next = acquireCursorStore(facility, 'primary')
    expect(open).toHaveBeenCalledTimes(1)
    unblock()
    await last
    const reopened = await next
    expect(open).toHaveBeenCalledTimes(2)
    expect(await reopened.store.load()).toEqual(legacy)
    await reopened.release()
    await other.release()
    expect(close).toHaveBeenCalledTimes(2)
  })

  it('fails closed on invalid persisted data without deleting it; a later open retries', async () => {
    const invalid = { prs: { 'owner/repo#1': { headSHA: null } } }
    const records: Record<string, unknown> = { primary: invalid }
    const close = vi.fn(async () => {})
    const { facility, open } = medium(records, close)
    await expect(acquireCursorStore(facility, 'primary')).rejects.toMatchObject({ code: 'invalid-record' })
    expect(records.primary).toBe(invalid)
    expect(close).toHaveBeenCalledOnce()
    records.primary = { prs: {} }
    const result = await acquireCursorStore(facility, 'primary')
    expect(await result.store.load()).toEqual(records.primary)
    await result.release()
    expect(open).toHaveBeenCalledTimes(2)
  })
})

describe('StorageDomainCursorStore', () => {
  it('loads an absent record as an empty cursor', async () => {
    const table = fakeTable()
    const store: CursorStore = new StorageDomainCursorStore(table, 'reviewer')
    expect(await store.load()).toEqual({ prs: {} })
    expect(table.records.size).toBe(0)
  })

  it('persists and reloads the whole cursor under the account key', async () => {
    const table = fakeTable()
    const store: CursorStore = new StorageDomainCursorStore(table, 'reviewer')
    const state = emptyCursorState()
    markCursor(state, pr, CURSOR_STATUS_REVIEWED, new Date('2026-01-01T00:00:00.000Z'))
    await store.save(state)

    expect(table.records.has('reviewer')).toBe(true)
    const reloaded: CursorStore = new StorageDomainCursorStore(table, 'reviewer')
    expect(await reloaded.load()).toEqual(state)
  })

  it('keeps accounts independent under their own keys', async () => {
    const table = fakeTable()
    const org = new StorageDomainCursorStore(table, 'org')
    const personal = new StorageDomainCursorStore(table, 'personal')
    const orgState = emptyCursorState()
    markCursor(orgState, pr, CURSOR_STATUS_REVIEWED, new Date())
    const personalState = emptyCursorState()
    markCursor(personalState, { ...pr, number: 7 }, CURSOR_STATUS_MISSING_INSTRUCTIONS, new Date())
    await org.save(orgState)
    await personal.save(personalState)

    expect((await org.load()).prs['owner/repo#42']).toBeDefined()
    expect((await personal.load()).prs['owner/repo#42']).toBeUndefined()
    expect((await personal.load()).prs['owner/repo#7']).toBeDefined()
  })
})
