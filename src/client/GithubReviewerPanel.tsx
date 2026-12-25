import { useEffect, useId, useMemo, useRef, useState } from 'react'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { ReviewOutcomeView } from '../repository-catalog-contract.ts'
import { parseReviewerSessionKey } from '../session-key.ts'
import type { GithubReviewerCardFace } from './controller.ts'
import { GithubReviewerCard } from './GithubReviewerCard.tsx'
import { styles } from './styles.ts'

export type GithubReviewerPanelProps =
  PropsRuntime<'main'>
  & PropsLocale<'settings.githubReviewer'>
  & InjectFace<GithubReviewerCardFace & { openReviewSession(id: SessionId): void; outcomes(ids: readonly string[]): Promise<{ items: ReviewOutcomeView[] }> }>

const tabs = ['reviewSessions', 'settings'] as const
type Tab = typeof tabs[number]

/** Use the caller's visible catalog. Never open histories just to populate the list. */
function ReviewSessions({ useSessions, useWorkspaces, openReviewSession, outcomes, t }: GithubReviewerPanelProps) {
  const ids = useSessions(list => list.ids)
  const byId = useSessions(list => list.byId)
  const phase = useSessions(list => list.phase)
  const archivedIds = useWorkspaces(list => list.archivedSessionIds)
  const workspaceReady = useWorkspaces(list => list.phase === 'ready')
  const [failed, setFailed] = useState<SessionId>()
  const [outcomeById, setOutcomeById] = useState<Record<string, ReviewOutcomeView>>({})
  useEffect(() => {
    if (typeof outcomes !== 'function') return
    let active = true
    void outcomes(ids.slice(0, 100)).then(result => {
      if (!active) return
      setOutcomeById(Object.fromEntries(result.items.map(item => [item.sessionId, item])))
    }).catch(() => {})
    return () => { active = false }
  }, [ids, outcomes])
  const locale = t('dateLocale')
  const date = useMemo(() => new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' }), [locale])
  const rows = useMemo(() => {
    const archived = new Set(archivedIds)
    return ids.flatMap(id => {
      const pr = parseReviewerSessionKey(id)
      if (!pr) return []
      const { title, running, updatedAt } = byId[id]
      return [{ id, ...pr, title, running, updatedAt, archived: archived.has(id) }]
    }).sort((a, b) => b.updatedAt - a.updatedAt)
  }, [ids, byId, archivedIds])

  if (phase === 'pending') return <div className="ghr-session-empty" role="status">{t('sessionsLoading')}<progress /></div>
  if (!rows.length) return (
    <div className="ghr-session-empty" role="status">
      <svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
        <circle cx="6" cy="5" r="2.5" /><circle cx="6" cy="19" r="2.5" /><circle cx="18" cy="19" r="2.5" />
        <path d="M6 7.5v9M18 16.5V9a4 4 0 0 0-4-4h-3m3-3-3 3 3 3" />
      </svg>
      <h2>{t('sessionsEmpty')}</h2><p className="ghr-hint">{t('sessionsEmptyHint')}</p>
    </div>
  )
  return (
    <ul className="ghr-sessions" aria-label={t('reviewSessions')}>
      {rows.map(row => {
        const customTitle = row.title && row.title !== `Review ${row.repository} PR ${row.number}`
        return (
          <li key={row.id}>
            <button type="button" disabled={!workspaceReady || row.archived} title={row.archived ? t('archiveHint') : undefined} onClick={() => {
              setFailed(undefined)
              try { openReviewSession(row.id) } catch { setFailed(row.id) }
            }}>
              <span className="ghr-session-name">
                <strong>{row.repository} <span>#{row.number}</span></strong>
                <small>{row.account}{customTitle ? ` · ${row.title}` : ''}</small>
              </span>
              <span className="ghr-session-meta">
                <span data-running={row.running && !row.archived}>{t(row.archived ? 'archived' : outcomeById[row.id]?.state === 'paused' ? 'paused' : outcomeById[row.id]?.state === 'skipped' ? 'skipped' : outcomeById[row.id]?.state === 'failed' ? 'error' : row.running ? 'running' : 'idle')}</span>
                <time title={t('updated')} dateTime={new Date(row.updatedAt).toISOString()}>{date.format(row.updatedAt)}</time>
              </span>
            </button>
            {failed === row.id && <p className="ghr-warning" role="alert">{t('sessionOpenError')}</p>}
            {outcomeById[row.id]?.reason && <p className="ghr-hint ghr-session-reason">{outcomeById[row.id].reason}</p>}
          </li>
        )
      })}
    </ul>
  )
}

/** Global main-panel entry opened from the DSH left sidebar. */
export function GithubReviewerPanel(props: GithubReviewerPanelProps) {
  const prefix = useId()
  const [active, setActive] = useState<Tab>('reviewSessions')
  // Don't request settings or the model catalog on entry. Once opened, retain the editor's draft and custom mode.
  const [visitedSettings, setVisitedSettings] = useState(false)
  const buttons = useRef<Array<HTMLButtonElement | null>>([])
  const select = (tab: Tab) => {
    if (tab === 'settings') setVisitedSettings(true)
    setActive(tab)
  }
  return (
    <main className="ghr-panel">
      <style>{styles}</style>
      <div className="ghr-page">
        <header className="ghr-heading"><h1>{props.t('title')}</h1></header>
        <div className="ghr-tabs" role="tablist" aria-label={props.t('title')}>
          {tabs.map((tab, index) => (
            <button key={tab} type="button" role="tab" ref={el => { buttons.current[index] = el }}
              id={`${prefix}-${tab}`} aria-controls={`${prefix}-${tab}-panel`}
              aria-selected={active === tab} tabIndex={active === tab ? 0 : -1}
              onClick={() => select(tab)} onKeyDown={event => {
                const next = event.key === 'Home' ? 0 : event.key === 'End' ? 1
                  : event.key === 'ArrowLeft' || event.key === 'ArrowRight' ? 1 - index : undefined
                if (next === undefined) return
                event.preventDefault()
                select(tabs[next])
                buttons.current[next]?.focus()
              }}>{props.t(tab)}</button>
          ))}
        </div>
        {tabs.map(tab => (
          <div key={tab} role="tabpanel" id={`${prefix}-${tab}-panel`} aria-labelledby={`${prefix}-${tab}`} hidden={active !== tab}>
            {tab === 'reviewSessions'
              ? active === tab && <ReviewSessions {...props} />
              : visitedSettings && <GithubReviewerCard {...props} />}
          </div>
        ))}
      </div>
    </main>
  )
}
