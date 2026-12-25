import { produce, type Draft } from 'immer'

/** The two-method observable contract consumed by the slot renderer. */
export interface Observable<T> {
  getSnapshot(): T
  subscribe(listener: () => void): () => void
}

export function createStore<T>(initial: T) {
  let current = initial
  const listeners = new Set<() => void>()
  return {
    getSnapshot: () => current,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    update(change: (draft: Draft<T>) => void) {
      const next = produce(current, change)
      if (next === current) return
      current = next
      for (const listener of listeners) listener()
    },
  }
}
