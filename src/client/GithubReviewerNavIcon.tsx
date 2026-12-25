import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import { GithubReviewerGlyph } from './icons.tsx'

export function GithubReviewerNavIcon({ size }: PropsRuntime<'sidebar.panellist'>) {
  return <GithubReviewerGlyph size={size} />
}
