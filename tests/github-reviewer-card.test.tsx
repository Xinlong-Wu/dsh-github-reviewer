// @vitest-environment jsdom

import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { GithubReviewerCard, type GithubReviewerCardProps } from '../src/client/GithubReviewerCard.tsx'
import { GithubReviewerPanel, type GithubReviewerPanelProps } from '../src/client/GithubReviewerPanel.tsx'
import { DEFAULT_REVIEW_INSTRUCTIONS } from '../src/default-instructions.ts'
import type { GithubReviewerCardState } from '../src/client/controller.ts'
import { en } from '../src/client/locales.ts'

function state(overrides: Partial<GithubReviewerCardState> = {}): GithubReviewerCardState {
  return {
    form: 'ready', health: { state: 'running', repositories: 3 }, checking: false,
    canListModels: true, canListRepositories: true,
    writable: true,
    saving: false,
    dirty: false,
    failed: false,
    saved: false,
    fields: {
      pollIntervalMs: { text: '120000', overridden: false, invalid: false },
      workspaceDir: { text: '/tmp/reviewer', overridden: false, invalid: false },
      workspaceTitle: { text: 'GithubReviewer', overridden: false, invalid: false },
      maxToolCalls: { text: '30', overridden: false, invalid: false },
      toolTimeoutMs: { text: '30000', overridden: false, invalid: false },
      toolResultLimit: { text: '60000', overridden: false, invalid: false },
      timeoutMs: { text: '900000', overridden: false, invalid: false },
      defaultInstructions: { text: '', overridden: false, invalid: false },
      commandAuthorAssociations: { text: 'OWNER', overridden: false, invalid: false },
    },
    repositories: {
      rows: [{ owner: 'owner', repository: 'repo' }],
      overridden: false,
      invalid: false,
    },
    repositoryCatalog: {
      loading: false,
      loaded: true,
      error: null,
      repositories: [{ owner: 'owner', repository: 'repo', fullName: 'owner/repo', private: false }],
    },
    models: {
      rows: [{ provider: 'openai', model: 'gpt' }],
      overridden: false,
      invalid: false,
    },
    modelCatalog: {
      loading: false,
      error: null,
      failures: [],
      groups: [
        { id: 'openai', name: 'OpenAI', models: [{ id: 'gpt', name: 'GPT' }] },
        { id: 'deepseek', name: 'DeepSeek', models: [{ id: 'chat', name: 'Chat' }] },
        { id: 'empty', name: 'Empty provider', models: [] },
      ],
    },
    ...overrides,
  }
}

function props(snapshot: GithubReviewerCardState) {
  const t: GithubReviewerCardProps['t'] = key => Object.hasOwn(en, key) ? en[key as keyof typeof en] : key
  return {
    useGithubReviewerCard: <T,>(selector: (value: GithubReviewerCardState) => T) => selector(snapshot),
    t,
    open: vi.fn(() => () => {}), refresh: vi.fn(),
    edit: vi.fn(),
    reset: vi.fn(),
    addRepository: vi.fn(),
    editRepository: vi.fn(),
    ensureRepositoryCatalog: vi.fn(),
    retryRepositoryCatalog: vi.fn(),
    removeRepository: vi.fn(),
    addModel: vi.fn(),
    editModelProvider: vi.fn(),
    editModel: vi.fn(),
    removeModel: vi.fn(),
    moveModel: vi.fn(),
    retryModels: vi.fn(),
    save: vi.fn(),
    discard: vi.fn(),
  }
}

globalThis.IS_REACT_ACT_ENVIRONMENT = true

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => { root.unmount() })
  container.remove()
})

function render(snapshot: GithubReviewerCardState) {
  const injected = props(snapshot)
  act(() => { root.render(<GithubReviewerCard {...injected} />) })
  return injected
}

describe('GithubReviewerPanel', () => {
  function panel(rows: Array<{ id: string; title?: string; origin?: 'side'; running?: boolean; updatedAt: number }>, archived: string[] = [], outcomeItems: unknown[] = []) {
    const face = props(state())
    const list = { ids: rows.map(row => row.id), byId: Object.fromEntries(rows.map(row => [row.id, row])), phase: 'ready' }
    const openReviewSession = vi.fn()
    const outcomes = vi.fn(async () => ({ items: outcomeItems }))
    const injected = {
      ...face, openReviewSession, outcomes,
      useSessions: (select: (value: typeof list) => unknown) => select(list),
      useWorkspaces: (select: (value: { phase: string; archivedSessionIds: string[] }) => unknown) => select({ phase: 'ready', archivedSessionIds: archived }),
    } as unknown as GithubReviewerPanelProps
    const redraw = () => act(() => { root.render(<GithubReviewerPanel {...injected} />) })
    redraw()
    return { face, openReviewSession, outcomes, list, redraw }
  }

  it('shows only catalogued PR sessions across accounts, newest first, and opens the original session', () => {
    const first = 'github:personal:org:repo:pr:42'
    const second = 'github:team:org:repo:pr:42'
    const { face, openReviewSession } = panel([
      { id: first, updatedAt: 1 }, { id: second, origin: 'side', updatedAt: 3, running: true, title: 'Fix pagination' },
      { id: 'ordinary-side-chat', origin: 'side', updatedAt: 4 },
      { id: 'github:team:org:repo:pr:0', updatedAt: 4 }, { id: 'ordinary', title: 'Review org/repo PR 42', updatedAt: 5 },
      { id: 'github:team:org:repo:pr:42:child', updatedAt: 6 },
    ], [first])
    expect(container.querySelectorAll('h1')).toHaveLength(1)
    expect(container.querySelector('h1')?.textContent).toBe(en.title)
    expect(container.querySelector('[role=tab][aria-selected=true]')?.textContent).toBe(en.reviewSessions)
    expect(face.open).not.toHaveBeenCalled()
    const rows = container.querySelectorAll<HTMLButtonElement>('.ghr-sessions button')
    expect(rows).toHaveLength(2)
    expect(rows[0].textContent).toContain('org/repo #42')
    expect(rows[0].textContent).toContain('team · Fix pagination')
    expect(rows[0].textContent).toContain(en.running)
    expect(rows[1].textContent).toContain(en.archived)
    expect(rows[1].disabled).toBe(true)
    expect(openReviewSession).not.toHaveBeenCalled()
    act(() => { rows[0].click() })
    expect(openReviewSession).toHaveBeenCalledWith(second)
  })

  it('distinguishes empty and pending catalogs and retains the settings editor across tab switches', () => {
    const { face, list, redraw } = panel([])
    expect(container.textContent).toContain(en.sessionsEmpty)
    list.phase = 'pending'
    redraw()
    expect(container.textContent).toContain(en.sessionsLoading)
    expect(container.textContent).not.toContain(en.sessionsEmpty)
    const tabs = container.querySelectorAll<HTMLButtonElement>('[role=tab]')
    expect(Array.from(tabs, tab => tab.textContent)).toEqual([en.reviewSessions, en.settings])
    act(() => { tabs[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })) })
    expect(document.activeElement).toBe(tabs[1])
    const editor = container.querySelector('textarea')!
    expect(editor).not.toBeNull()
    act(() => { tabs[0].click() })
    expect(editor.closest('[role=tabpanel]')?.hasAttribute('hidden')).toBe(true)
    act(() => { tabs[1].click() })
    expect(container.querySelector('textarea')).toBe(editor)
    expect(face.open).toHaveBeenCalledOnce()
  })

  it('renders persisted review outcome and reason without blocking session navigation', async () => {
    panel([{ id: 'github:team:org:repo:pr:42', updatedAt: 1 }], [], [{ sessionId: 'github:team:org:repo:pr:42', state: 'paused', reason: 'generated files' }])
    await vi.waitFor(() => expect(container.textContent).toContain(en.paused))
    expect(container.textContent).toContain('generated files')
  })
})

describe('GithubReviewerCard', () => {
  it('displays the Host count, numeric limits and the actual fallback as a placeholder only', () => {
    const face = render(state())
    expect(container.querySelector('.ghr-status')?.textContent).toContain('Monitored repositories: 3')
    expect(face.open).toHaveBeenCalledOnce()
    const numbers = container.querySelectorAll<HTMLInputElement>('.ghr-grid input[type=number]')
    expect([...numbers].map(input => input.min)).toEqual(['1000', '1', '1', '1', '1'])
    expect([...numbers].every(input => input.step === '1')).toBe(true)
    expect(container.querySelector('.ghr-grid input[type=text]')).toBeNull()
    expect(container.querySelector('.ghr-grid')?.previousElementSibling?.textContent).toBe('Review settings')
    expect(container.querySelector('[id$="-workspaceDir"], [id$="-workspaceTitle"]')).toBeNull()
    const instructions = container.querySelector('textarea')!
    expect(instructions.placeholder).toBe(DEFAULT_REVIEW_INSTRUCTIONS)
    expect(instructions.value).toBe('')
    expect(face.edit).not.toHaveBeenCalled()
  })

  it('keeps status and read-only state without the setup or permission hints', () => {
    render(state({ dirty: true }))
    expect(container.textContent).toContain('Unsaved')
    render(state({ health: { state: 'unconfigured', repositories: 0 }, writable: false }))
    expect(container.textContent).toContain(en.unconfigured)
    expect(container.querySelector('.ghr-notice')).toBeNull()
    expect(container.querySelector('.ghr-permission-card p')).toBeNull()
    expect(container.textContent).toContain(en.readOnly)
    expect(container.querySelector('input')?.disabled).toBe(true)
  })

  it('announces accepted settings independently of runtime status', () => {
    render(state({ saved: true, health: { state: 'starting', repositories: 0 } }))
    expect(container.querySelector('.ghr-actions [role="status"]')?.textContent).toBe(en.saved)
    expect(container.querySelector('.ghr-status [role="status"]')?.textContent).toContain(en.starting)
    render(state({ saved: false, dirty: true, failed: true }))
    expect(container.querySelector('.ghr-actions')?.textContent).not.toContain(en.saved)
    expect(container.querySelector('.ghr-actions')?.textContent).toContain(en.saveFailed)
  })

  it.each(['error', 'unconfigured'] as const)('keeps the prior active runtime explicit when new settings are %s', stateName => {
    render(state({ health: { state: stateName, repositories: 2 } }))
    expect(container.querySelector('.ghr-status')?.textContent).toContain(`${en.previousRepositories}: 2`)
    expect(container.textContent).toContain(en.previousRuntimeHint)
  })

  it('renders loading and retry instead of an empty page or an ungated form', () => {
    render(state({ health: null, checking: true }))
    expect(container.textContent).toContain(en.checking)
    const face = render(state({ health: null, checking: false }))
    expect(container.textContent).toContain(en.statusUnavailable)
    expect(container.querySelector('.ghr-body')).toBeNull()
    act(() => { container.querySelector('button')?.click() })
    expect(face.refresh).toHaveBeenCalledOnce()
  })

  it('renders repository rows instead of a multiline repository textarea', () => {
    const injected = render(state())

    expect(container.querySelectorAll('.ghr-collection textarea')).toHaveLength(0)
    const repositoryInputs = container.querySelectorAll<HTMLInputElement>('.ghr-collection:first-of-type input')
    expect([...repositoryInputs].map(input => input.value)).toEqual(['owner', 'repo'])
    const add = container.querySelector<HTMLButtonElement>('button[aria-label="Add repository"]')
    const remove = container.querySelector<HTMLButtonElement>('button[aria-label="Remove: owner/repo, Position 1"]')
    expect(add?.textContent).toBe('')
    expect(add?.querySelector('svg')).not.toBeNull()
    expect(remove?.textContent).toBe('')
    expect(remove?.querySelector('svg')).not.toBeNull()
    act(() => { add?.click() })
    expect(injected.addRepository).toHaveBeenCalledTimes(1)
  })

  const policy = () => container.querySelector<HTMLSelectElement>('select[aria-label="Command author associations"]')!
  const picker = () => container.querySelector<HTMLSelectElement>('select[aria-label="Add an author identity…"]')
  function choose(select: HTMLSelectElement, value: string) {
    act(() => {
      select.value = value
      select.dispatchEvent(new Event('change', { bubbles: true }))
    })
  }

  it.each(['OWNER, MEMBER, COLLABORATOR', 'OWNER, MEMBER'])('keeps custom selected when edits match presets, starting from %s', text => {
    const snapshot = state()
    snapshot.fields.commandAuthorAssociations.text = text
    const face = props(snapshot)
    const redraw = () => root.render(<GithubReviewerCard {...face} />)
    face.edit.mockImplementation((field, value) => {
      expect(field).toBe('commandAuthorAssociations')
      snapshot.fields.commandAuthorAssociations.text = value
      snapshot.dirty = true
      redraw()
    })
    act(redraw)
    if (policy().value === 'maintainers') choose(policy(), 'custom')
    else choose(picker()!, 'COLLABORATOR')
    expect(policy().value).toBe('custom')
    expect(picker()!.disabled).toBe(false)
    expect(picker()!.querySelector('option[value="OWNER"]')).toBeNull()
    choose(picker()!, 'CONTRIBUTOR')
    expect(face.edit).toHaveBeenLastCalledWith('commandAuthorAssociations', 'OWNER, MEMBER, COLLABORATOR, CONTRIBUTOR')
    expect(policy().value).toBe('custom')
    expect(picker()!.querySelector('option[value="CONTRIBUTOR"]')).toBeNull()
    act(() => { container.querySelector<HTMLButtonElement>('.ghr-chip button[aria-label="Remove: Contributor"]')!.click() })
    expect(policy().value).toBe('custom')
    expect(picker()!.querySelector('option[value="CONTRIBUTOR"]')).not.toBeNull()
    for (const id of ['contributors', 'maintainers', 'any']) {
      choose(policy(), id)
      expect(policy().value).toBe(id)
      expect(picker()).toBeNull()
      expect(container.querySelector('.ghr-chip button')).toBeNull()
    }
  })

  it.each(['discard', 'reset'] as const)('locks the restored preset after %s', action => {
    const snapshot = state({ dirty: true })
    snapshot.fields.commandAuthorAssociations = { text: 'OWNER, MEMBER, COLLABORATOR, CONTRIBUTOR', overridden: true, invalid: false }
    const face = render(snapshot)
    choose(policy(), 'custom')
    expect(policy().value).toBe('custom')
    expect(face.edit).not.toHaveBeenCalled()
    const button = action === 'discard' ? '.ghr-actions button' : '.ghr-permission-card .ghr-field-head button'
    act(() => { container.querySelector<HTMLButtonElement>(button)!.click() })
    expect(face[action]).toHaveBeenCalledOnce()
    expect(policy().value).toBe('contributors')
    expect(picker()).toBeNull()
    expect(container.querySelector('.ghr-chip button')).toBeNull()
  })

  it('locks a preset after the settings value arrives asynchronously', () => {
    let snapshot = state({ fields: { ...state().fields, commandAuthorAssociations: { text: '', overridden: false, invalid: false } } })
    const injected = props(snapshot)
    act(() => { root.render(<GithubReviewerCard {...injected} />) })
    snapshot = state({ fields: { ...snapshot.fields, commandAuthorAssociations: { text: 'OWNER, MEMBER, COLLABORATOR', overridden: false, invalid: false } } })
    injected.useGithubReviewerCard = selector => selector(snapshot)
    act(() => { root.render(<GithubReviewerCard {...injected} />) })
    expect(policy().value).toBe('maintainers')
    expect(picker()).toBeNull()
    expect(container.querySelector('.ghr-chip button')).toBeNull()
  })

  it('locks the repository contributors preset, not only maintainers', () => {
    render(state({
      fields: {
        ...state().fields,
        commandAuthorAssociations: {
          text: 'OWNER, MEMBER, COLLABORATOR, CONTRIBUTOR',
          overridden: false,
          invalid: false,
        },
      },
    }))
    expect(policy().value).toBe('contributors')
    expect(container.querySelectorAll('.ghr-chip')).toHaveLength(4)
    expect(picker()).toBeNull()
    expect(container.querySelector('.ghr-chip button')).toBeNull()
  })

  it('filters editable repository suggestions by owner and lazy-loads on focus', () => {
    const injected = render(state({
      repositories: { rows: [{ owner: 'alpha', repository: '' }], overridden: true, invalid: true },
      repositoryCatalog: {
        loading: false,
        loaded: true,
        error: null,
        repositories: [
          { owner: 'alpha', repository: 'one', fullName: 'alpha/one', private: false },
          { owner: 'alpha', repository: 'two', fullName: 'alpha/two', private: true },
          { owner: 'beta', repository: 'other', fullName: 'beta/other', private: false },
        ],
      },
    }))

    const inputs = container.querySelectorAll<HTMLInputElement>('[role="combobox"]')
    act(() => { inputs[1]?.focus() })
    expect(injected.ensureRepositoryCatalog).toHaveBeenCalledTimes(1)
    const visibleOptions = [...container.querySelectorAll<HTMLElement>('[role="option"]')]
      .filter(option => !option.closest('[hidden]'))
    expect(visibleOptions.map(option => option.textContent)).toEqual(['one', 'two'])
    expect(visibleOptions.every(option => option.tabIndex === -1)).toBe(true)

    act(() => {
      inputs[1]?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    })
    expect(injected.editRepository).not.toHaveBeenCalled()
    act(() => {
      inputs[1]?.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
    })
    act(() => {
      inputs[1]?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    })
    expect(injected.editRepository).toHaveBeenCalledWith(0, 'repository', 'one')
  })

  it('focuses the new owner field only in the view whose Add button was activated', () => {
    let snapshot = state()
    const main = props(snapshot)
    const settings = props(snapshot)
    main.useGithubReviewerCard = settings.useGithubReviewerCard = selector => selector(snapshot)
    const renderBoth = () => root.render(<><GithubReviewerCard {...main} /><GithubReviewerCard {...settings} /></>)
    main.addRepository.mockImplementation(() => {
      snapshot = { ...snapshot, repositories: { rows: [...snapshot.repositories.rows, { owner: '', repository: '' }], overridden: true, invalid: true } }
      renderBoth()
    })
    act(renderBoth)
    const add = container.querySelector<HTMLButtonElement>('button[aria-label="Add repository"]')!
    act(() => { add.focus(); add.click() })
    const pages = container.querySelectorAll('.ghr-settings')
    const newOwner = pages[0].querySelectorAll<HTMLInputElement>('[role="combobox"]')[2]
    expect(document.activeElement).toBe(newOwner)
    expect(main.ensureRepositoryCatalog).toHaveBeenCalledOnce()
    expect(settings.ensureRepositoryCatalog).not.toHaveBeenCalled()
  })

  it('warns for catalog misses without disabling manual save', () => {
    render(state({
      dirty: true,
      repositories: { rows: [{ owner: 'manual', repository: 'repo' }], overridden: true, invalid: false },
    }))

    expect(container.textContent).toContain(en.repositoryCatalogUnknown)
    expect(container.querySelector<HTMLButtonElement>('.ghr-primary')?.disabled).toBe(false)
  })

  it('renders provider and model selects from the Host model catalog', () => {
    const injected = render(state())

    const selects = container.querySelectorAll<HTMLSelectElement>('.ghr-collection:nth-of-type(2) select')
    expect(selects).toHaveLength(2)
    expect([...selects[0].options].map(option => option.textContent)).toEqual(['OpenAI', 'DeepSeek'])
    expect([...selects[1].options].map(option => option.textContent)).toEqual(['GPT'])
    const add = container.querySelector<HTMLButtonElement>('button[aria-label="Add model"]')
    const remove = container.querySelector<HTMLButtonElement>('button[aria-label="Remove: openai/gpt, Position 1"]')
    expect(add?.textContent).toBe('')
    expect(add?.querySelector('svg')).not.toBeNull()
    expect(remove?.textContent).toBe('')
    expect(remove?.querySelector('svg')).not.toBeNull()

    act(() => {
      selects[0].value = 'deepseek'
      selects[0].dispatchEvent(new Event('change', { bubbles: true }))
    })
    expect(injected.editModelProvider).toHaveBeenCalledWith(0, 'deepseek')
  })

  it('moves model priority by drag and keyboard', () => {
    const injected = render(state({
      models: {
        rows: [{ provider: 'openai', model: 'gpt' }, { provider: 'deepseek', model: 'chat' }],
        overridden: true,
        invalid: false,
      },
    }))

    const handles = container.querySelectorAll<HTMLButtonElement>('.ghr-drag-handle')
    const rows = container.querySelectorAll<HTMLDivElement>('.ghr-model-row')
    const data = new Map<string, string>()
    const dataTransfer = {
      effectAllowed: 'none',
      dropEffect: 'none',
      setData(type: string, payload: string) { data.set(type, payload) },
      getData(type: string) { return data.get(type) ?? '' },
      setDragImage: vi.fn(),
    }
    const dragStart = new Event('dragstart', { bubbles: true })
    Object.defineProperty(dragStart, 'dataTransfer', { value: dataTransfer })
    const dragOver = new Event('dragover', { bubbles: true, cancelable: true })
    Object.defineProperty(dragOver, 'dataTransfer', { value: dataTransfer })
    const drop = new Event('drop', { bubbles: true, cancelable: true })
    Object.defineProperty(drop, 'dataTransfer', { value: dataTransfer })

    act(() => {
      handles[0].dispatchEvent(dragStart)
      rows[1].dispatchEvent(dragOver)
      rows[1].dispatchEvent(drop)
    })
    expect(dataTransfer.setDragImage).toHaveBeenCalledWith(rows[0], 0, 0)
    expect(injected.moveModel).toHaveBeenCalledWith(0, 1)

    const refreshedHandles = container.querySelectorAll<HTMLButtonElement>('.ghr-drag-handle')
    act(() => { refreshedHandles[1].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true })) })
    expect(injected.moveModel).toHaveBeenCalledWith(1, 0)
  })

  it('clears a target shadow as soon as the pointer leaves the block', () => {
    render(state({
      models: {
        rows: [{ provider: 'openai', model: 'gpt' }, { provider: 'deepseek', model: 'chat' }],
        overridden: true,
        invalid: false,
      },
    }))

    const data = new Map<string, string>()
    const dataTransfer = {
      effectAllowed: 'none',
      dropEffect: 'none',
      setData(type: string, payload: string) { data.set(type, payload) },
      getData(type: string) { return data.get(type) ?? '' },
      setDragImage: vi.fn(),
    }
    const event = (type: string) => {
      const value = new Event(type, { bubbles: true, cancelable: true })
      Object.defineProperty(value, 'dataTransfer', { value: dataTransfer })
      return value
    }
    const handles = container.querySelectorAll<HTMLButtonElement>('.ghr-drag-handle')
    act(() => { handles[0].dispatchEvent(event('dragstart')) })

    let target = container.querySelectorAll<HTMLDivElement>('.ghr-model-row')[1]
    act(() => {
      target.dispatchEvent(event('dragenter'))
      target.dispatchEvent(event('dragenter'))
    })
    target = container.querySelectorAll<HTMLDivElement>('.ghr-model-row')[1]
    expect(target.classList.contains('ghr-model-row-target')).toBe(true)

    act(() => { target.dispatchEvent(event('dragleave')) })
    target = container.querySelectorAll<HTMLDivElement>('.ghr-model-row')[1]
    expect(target.classList.contains('ghr-model-row-target')).toBe(true)

    act(() => { target.dispatchEvent(event('dragleave')) })
    target = container.querySelectorAll<HTMLDivElement>('.ghr-model-row')[1]
    expect(target.classList.contains('ghr-model-row-target')).toBe(false)
  })

  it('keeps keyboard focus on the candidate after it moves', () => {
    let snapshot = state({
      models: {
        rows: [{ provider: 'openai', model: 'gpt' }, { provider: 'deepseek', model: 'chat' }],
        overridden: true,
        invalid: false,
      },
    })
    const injected = props(snapshot)
    injected.useGithubReviewerCard = selector => selector(snapshot)
    injected.moveModel.mockImplementation((fromIndex: number, toIndex: number) => {
      const rows = snapshot.models.rows.map(row => ({ ...row }))
      const [row] = rows.splice(fromIndex, 1)
      if (row !== undefined) rows.splice(toIndex, 0, row)
      snapshot = { ...snapshot, models: { ...snapshot.models, rows } }
      root.render(<GithubReviewerCard {...injected} />)
    })
    act(() => { root.render(<GithubReviewerCard {...injected} />) })

    const first = container.querySelectorAll<HTMLButtonElement>('.ghr-drag-handle')[0]
    act(() => {
      first.focus()
      first.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
    })

    expect(snapshot.models.rows[1]).toEqual({ provider: 'openai', model: 'gpt' })
    expect(document.activeElement?.getAttribute('aria-label')).toBe('Move model candidate: openai/gpt, Position 2')
    expect(container.querySelector('[aria-live="polite"]')?.textContent).toBe('Position: 2')
  })

  it('disables icon actions and rejects drops in read-only mode', () => {
    const injected = render(state({
      writable: false,
      models: {
        rows: [{ provider: 'openai', model: 'gpt' }, { provider: 'deepseek', model: 'chat' }],
        overridden: true,
        invalid: false,
      },
    }))

    expect(container.querySelector<HTMLButtonElement>('button[aria-label="Add repository"]')?.disabled).toBe(true)
    expect(container.querySelector<HTMLButtonElement>('button[aria-label="Add model"]')?.disabled).toBe(true)
    const handle = container.querySelector<HTMLButtonElement>('.ghr-drag-handle')
    expect(handle?.disabled).toBe(true)
    expect(handle?.getAttribute('draggable')).toBe('false')

    const dataTransfer = { getData: () => '0' }
    const drop = new Event('drop', { bubbles: true, cancelable: true })
    Object.defineProperty(drop, 'dataTransfer', { value: dataTransfer })
    const rows = container.querySelectorAll<HTMLDivElement>('.ghr-model-row')
    act(() => { rows[1].dispatchEvent(drop) })
    expect(injected.moveModel).not.toHaveBeenCalled()
  })

  it('shows valid empty repository and model states', () => {
    render(state({
      repositories: { rows: [], overridden: true, invalid: false },
      models: { rows: [], overridden: true, invalid: false },
    }))

    expect(container.textContent).toContain(en.repositoriesEmpty)
    expect(container.textContent).toContain('No explicit model candidates.')
    const save = [...container.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent === 'Save and restart reviewer')
    expect(save?.disabled).toBe(true)
  })
})
