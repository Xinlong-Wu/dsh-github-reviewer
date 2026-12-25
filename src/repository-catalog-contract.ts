/** JSON fields shared by the Host repository catalog Remote and browser settings card. */

/** One GitHub repository visible to the configured reviewer credential. */
export interface AccessibleRepository {
  owner: string
  repository: string
  fullName: string
  private: boolean
}

/** Complete repository catalog returned to the browser. */
export interface RepositoryCatalog {
  repositories: AccessibleRepository[]
}

/** Health of the configured reviewer, not a GitHub connectivity or token check. */
export interface ReviewerStatus {
  state: 'unconfigured' | 'starting' | 'running' | 'idle' | 'error'
  /** Number of repositories in the active generation (zero when none is active). */
  repositories: number
}

export type ReviewOutcomeState = 'reviewed' | 'replied' | 'skipped' | 'paused' | 'failed' | 'uncertain' | 'reviewing'
export interface ReviewOutcomeView {
  sessionId: string
  state: ReviewOutcomeState
  reason?: string
  updatedAt?: string
}
export interface ReviewOutcomes { items: ReviewOutcomeView[] }
