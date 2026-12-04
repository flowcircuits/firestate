import { vi, describe, it, expect, beforeEach, afterEach, assert } from 'vitest'

vi.mock('firebase/firestore', async () => {
    const actual =
        await vi.importActual<typeof import('firebase/firestore')>(
            'firebase/firestore'
        )
    const { buildFirestoreMock } = await import('./test-harness')
    return buildFirestoreMock(actual as unknown as Record<string, unknown>)
})

import { FieldPath } from 'firebase/firestore'
import type { DocumentHandle, CollectionHandle } from '../types'
import { createHarness, type Harness } from './test-harness'
import { createCollectionSubscription } from '../core/collection'
import { createDocumentSubscription } from '../core/document'
import { defineCollection, defineDocument } from '../registry/schema'
import { createStore, type FirestateStore } from '../core/store'

interface Data {
    f: string
    remote: number
}

const docDef = defineDocument<Data>({ collection: 'docs', id: 'd1' })
const itemsDef = defineCollection<Data>({ path: 'items' })

let store: FirestateStore
let h: Harness
let stop: () => void

beforeEach(() => {
    vi.clearAllMocks()
    store = createStore({ firestore: {} as never, autosave: 0 })
    h = createHarness()
})

afterEach(() => stop())

describe.each(['document', 'collection'] as const)(
    '%s edits before a write listener echo',
    (kind) => {
        it.each(['A', 'C'])(
            'keeps the newer %s edit dirty and writes it on the next sync',
            async (latest) => {
                const sub =
                    kind === 'document'
                        ? createDocumentSubscription({
                              store,
                              definition: docDef,
                          })
                        : createCollectionSubscription({
                              store,
                              definition: itemsDef,
                          })
                stop = sub.stop
                sub.load()
                const snapshot = (data: Data, pending = false) => {
                    if (kind === 'document') {
                        h.fireDocSnapshot(data, { hasPendingWrites: pending })
                    } else {
                        h.fireCollectionSnapshot(
                            { X: data },
                            { hasPendingWrites: pending }
                        )
                    }
                }
                const update = (f: string) => {
                    if (kind === 'document') {
                        const handle = sub.getHandle() as DocumentHandle<Data>
                        handle.update({ f })
                    } else {
                        const handle = sub.getHandle() as CollectionHandle<Data>
                        handle.update({ X: { f } })
                    }
                }
                const data = () => {
                    const value = sub.getState().data
                    return kind === 'document'
                        ? (value as Data)
                        : (value as Record<string, Data>).X!
                }
                const expectWrite = (f: string) => {
                    const [commit] = h.pendingCommits()
                    assert(commit)
                    expect(commit.kind).toBe(
                        kind === 'document' ? 'update' : 'batch'
                    )
                    if (kind === 'collection')
                        expect(commit.ops).toHaveLength(1)
                    const args =
                        kind === 'document'
                            ? commit.fieldArgs
                            : commit.ops?.[0]?.fieldArgs
                    expect(args).toEqual([new FieldPath('f'), f])
                }

                snapshot({ f: 'A', remote: 0 })
                update('B')
                const first = sub.sync()
                await h.flushMicrotasks()
                expectWrite('B')

                // Returning to A is still a NEW edit, not a no-op against the
                // last confirmed snapshot. The outstanding write contains B.
                update(latest)
                snapshot({ f: 'B', remote: 1 }, true)
                expect(data()).toMatchObject({ f: latest, remote: 1 })
                expect(sub.getState().isSynced).toBe(false)

                h.resolveNextCommit()
                await first
                snapshot({ f: 'B', remote: 1 })
                expect(data().f).toBe(latest)
                expect(sub.getState().isSynced).toBe(false)

                const second = sub.sync()
                await h.flushMicrotasks()
                expectWrite(latest)
                snapshot({ f: latest, remote: 1 }, true)
                h.resolveNextCommit()
                await second
                snapshot({ f: latest, remote: 1 })
                expect(data()).toMatchObject({ f: latest, remote: 1 })
                expect(sub.getState().isSynced).toBe(true)
                await sub.sync()
                expect(h.commitCount()).toBe(2)
            }
        )
    }
)
