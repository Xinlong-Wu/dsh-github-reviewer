/** Browser companion: review sessions and settings in one sidebar panel. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type {} from '@deepseek-ai/dsh-api-remote-access/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import githubReviewerRemote from 'dsh-github-reviewer/remote'
import type { ReviewerSettings } from '../settings-contract.ts'
import type { ReviewOutcomes } from '../repository-catalog-contract.ts'
import { GithubReviewerCardController, SETTINGS_NAMESPACE } from './controller.ts'
import { GithubReviewerNavIcon } from './GithubReviewerNavIcon.tsx'
import { GithubReviewerPanel } from './GithubReviewerPanel.tsx'
import { en, zh } from './locales.ts'

const NS = 'settings.githubReviewer'
export const inject = ['slots', 'locale', 'remote', 'remote.models', 'remoteAccess', 'configForms']

export async function apply(ctx: Context): Promise<void> {
  await ctx.remote.$mount(githubReviewerRemote) // The gateway owns the mount on this fiber.
  ctx.effect(() => ctx.locale.register(NS, { en, zh }), 'github-reviewer locale')
  const label = ctx.locale.bind(NS)
  ctx.inject(['remote.githubReviewerCatalog'], (scope) => {
    scope.remoteAccess.whenAccess('settings/describe', () => scope.remoteAccess.whenAccess('githubReviewerCatalog/status', function* () {
      const controller = new GithubReviewerCardController({
        form: () => scope.configForms.get<ReviewerSettings>(SETTINGS_NAMESPACE),
        ensureSettings: async () => {
          const mirror = scope.configForms.describe()
          await mirror.ensure()
          if (mirror.getSnapshot().view === undefined) throw new Error('settings unavailable')
        },
        catalog: () => scope.remote.models.catalog(),
        status: async () => {
          const result = await scope.remote.githubReviewerCatalog.status()
          if (!result.ok) throw result.error
          return result.value
        },
        repositories: async signal => {
          const result = await scope.remote.githubReviewerCatalog.repositories(signal)
          if (!result.ok) throw result.error
          return result.value
        },
      })
      const face = {
        ...controller.inject(),
        openReviewSession(id: SessionId) {
          const navigation = scope.get('uiWorkspace')
          if (!navigation) throw new Error('Session navigation unavailable')
          navigation.openSession(id)
        },
        async outcomes(ids: readonly string[]): Promise<ReviewOutcomes> {
          const remote = scope.remote.githubReviewerCatalog as unknown as { outcomes(ids: string[]): Promise<{ ok: boolean; value?: ReviewOutcomes; error?: Error }> }
          const result = await remote.outcomes([...ids])
          if (!result.ok || result.value === undefined) throw result.error ?? new Error('review outcomes unavailable')
          return result.value
        },
      }
      yield scope.effect(() => () => controller.dispose(), 'github-reviewer editor')
      yield scope.on('connection/reset', () => { controller.reconnect() })
      for (const [endpoint, action] of [
        ['settings/mutate', 'mutate'], ['models/catalog', 'models'], ['githubReviewerCatalog/repositories', 'repositories'],
      ] as const) {
        yield scope.remoteAccess.whenAccess(endpoint, () => {
          controller.setAccess(action, true)
          return () => { controller.setAccess(action, false) }
        })
      }
      yield scope.slots.inject('main', () => scope.slots.register({
        name: 'main', key: SETTINGS_NAMESPACE, locale: NS, inject: () => face,
      }, GithubReviewerPanel))
      yield scope.slots.inject('sidebar.panellist', () => scope.slots.register({
        name: 'sidebar.panellist', id: SETTINGS_NAMESPACE, order: 30, label: () => label('title'),
      }, GithubReviewerNavIcon))
    }))
  })
}
