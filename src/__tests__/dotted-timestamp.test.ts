import { vi, describe, it, expect, beforeEach } from 'vitest'

vi.mock('firebase/firestore', async () => {
    const actual =
        await vi.importActual<typeof import('firebase/firestore')>(
            'firebase/firestore'
        )
    const { buildFirestoreMock } = await import('./test-harness')
    return buildFirestoreMock(actual as unknown as Record<string, unknown>)
})

import { FieldPath, serverTimestamp, Timestamp } from 'firebase/firestore'
import { createHarness, type Harness } from './test-harness'
import { createDocumentSubscription } from '../core/document'
import { createCollectionSubscription } from '../core/collection'
import { defineDocument, defineCollection } from '../registry/schema'
import { createStore, type FirestateStore } from '../core/store'

interface Dotted {
    'a.b'?: unknown
    a?: { b: string }
    m?: { 'a.b': unknown; a: { b: string } }
    title?: string
}

describe('optimistic serverTimestamp at literal dotted keys', () => {
    let store: FirestateStore
    let h: Harness

    beforeEach(() => {
        vi.clearAllMocks()
        store = createStore({ firestore: {} as never, autosave: 0 })
        h = createHarness()
    })

    it.each(['document', 'collection'] as const)(
        '%s preserves literal keys, frozen values, write sentinels, and server confirmation',
        async (kind) => {
            // Collection override paths include the doc ID; it too is literal.
            const id = 'd.1'
            const doc =
                kind === 'document'
                    ? createDocumentSubscription({
                          store,
                          definition: defineDocument<Dotted>({
                              collection: 'docs',
                              id,
                          }),
                          collectionPath: 'docs',
                          docId: id,
                      })
                    : undefined
            const coll =
                kind === 'collection'
                    ? createCollectionSubscription({
                          store,
                          definition: defineCollection<Dotted>({
                              path: 'docs',
                          }),
                          collectionPath: 'docs',
                      })
                    : undefined
            const sub = (doc ?? coll)!
            const confirm = (data: Dotted) =>
                doc
                    ? h.fireDocConfirmed(data)
                    : h.fireCollectionSnapshot({ [id]: data })
            const data = () =>
                (doc ? doc.getState().data : coll!.getState().data[id])!
            sub.load()
            const initial = {
                a: { b: 'sib' },
                m: { 'a.b': 1, a: { b: 'nested sib' } },
            }
            confirm(initial)
            const sibling = data().a
            const nestedSibling = data().m!.a
            const sentinel = serverTimestamp()
            if (doc) {
                doc.getHandle().update({ m: { 'a.b': sentinel } })
            } else {
                coll!.getHandle().update({ [id]: { m: { 'a.b': sentinel } } })
            }
            const nestedFrozen = data().m!['a.b']
            expect(nestedFrozen).toBeInstanceOf(Timestamp)

            if (doc) {
                doc.getHandle().update({ 'a.b': sentinel })
            } else {
                coll!.getHandle().update({ [id]: { 'a.b': sentinel } })
            }
            const frozen = data()['a.b']
            expect(frozen).toBeInstanceOf(Timestamp)
            expect(data().m!['a.b']).toBe(nestedFrozen)
            expect(data().a).toBe(sibling)
            expect(data().m!.a).toBe(nestedSibling)
            expect(data().a).toEqual({ b: 'sib' })
            expect(data().m!.a).toEqual({ b: 'nested sib' })

            // Another notification must not recapture either display value.
            if (doc) doc.getHandle().update({ title: 'edited' })
            else coll!.getHandle().update({ [id]: { title: 'edited' } })
            expect(data()['a.b']).toBe(frozen)
            expect(data().m!['a.b']).toBe(nestedFrozen)

            const pending = sub.sync()
            await h.flushMicrotasks()
            expect(h.pendingCommits()).toHaveLength(1)
            const commit = h.pendingCommits()[0]!
            const args = doc ? commit.fieldArgs! : commit.ops![0]!.fieldArgs!
            expect(args).toHaveLength(6)
            for (const segments of [['a.b'], ['m', 'a.b']]) {
                const index = args.findIndex(
                    (value, i) =>
                        i % 2 === 0 &&
                        value instanceof FieldPath &&
                        value.isEqual(new FieldPath(...segments))
                )
                expect(index).toBeGreaterThanOrEqual(0)
                expect(args[index + 1]).toBe(sentinel)
            }
            h.resolveNextCommit()
            await pending
            const confirmed = Timestamp.fromMillis(1234)
            confirm({
                ...initial,
                'a.b': confirmed,
                m: { ...initial.m, 'a.b': confirmed },
                title: 'edited',
            })
            expect(data()['a.b']).toEqual(confirmed)
            expect(data().m!['a.b']).toEqual(confirmed)
            expect(data().a).toEqual(initial.a)
            expect(data().m!.a).toEqual(initial.m.a)
            expect(sub.getState().isSynced).toBe(true)

            // A later snapshot must not be masked by a stale display override.
            confirm({ ...initial, 'a.b': 'server value' })
            expect(data()['a.b']).toBe('server value')
            expect(data().m!['a.b']).toBe(1)
            const count = h.commitCount()
            await sub.sync()
            expect(h.commitCount()).toBe(count)
            sub.stop()
        }
    )
})
