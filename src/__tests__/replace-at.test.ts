/**
 * `replaceAt(path, value)` through document and collection subscriptions:
 * local state, the exact write, undo/redo, edits coalesced before one sync,
 * and the rebase over concurrent remote edits.
 *
 * The replacement only shapes local state. The write is
 * `computeDiff(syncState, localState)`, so each key the replacement drops is
 * written as a `deleteField()` leaf and no other field is written.
 */
import { vi, describe, it, expect, beforeEach } from 'vitest'

vi.mock('firebase/firestore', async () => {
    const actual =
        await vi.importActual<typeof import('firebase/firestore')>(
            'firebase/firestore'
        )
    const { buildFirestoreMock } = await import('./test-harness')
    return buildFirestoreMock(actual as unknown as Record<string, unknown>)
})

import {
    deleteField,
    FieldPath,
    serverTimestamp,
    vector,
    type DocumentReference,
    type FieldValue,
    type Timestamp,
} from 'firebase/firestore'
import { initializeApp } from 'firebase/app'
import { createHarness, type Harness } from './test-harness'
import { createCollectionSubscription } from '../core/collection'
import { createDocumentSubscription } from '../core/document'
import { defineCollection, defineDocument } from '../registry/schema'
import { createStore, type FirestateStore } from '../core/store'
import type {
    CollectionHandle,
    DocumentFieldPath,
    DocumentHandle,
    FirestoreObject,
    UpdateOptions,
} from '../types'

type Load =
    | { method: 'DENSITY'; density: number }
    | { method: 'POWER'; power: number }

type Infiltration =
    | { method: 'ACH'; ach: number }
    | { method: 'FLOW_RATE'; flowRate: number }

interface Doc {
    name?: string
    load?: Load
    requirements?: Record<
        'COOLING' | 'HEATING',
        { infiltration?: Infiltration }
    >
    obj?: Record<string, unknown> | null
    when?: Date
    owner?: DocumentReference
    owners?: DocumentReference[]
}

interface Item extends Doc {
    id?: string
}

const docDef = defineDocument<Doc>({ collection: 'docs', id: 'd1' })
const itemsDef = defineCollection<Item>({ path: 'items' })

// A real modular DocumentReference (the harness mocks `doc`). It carries the
// Firestore instance, whose object graph has cycles.
const firestore =
    await vi.importActual<typeof import('firebase/firestore')>(
        'firebase/firestore'
    )
const ownerRef = firestore.doc(
    firestore.getFirestore(
        initializeApp({ projectId: 'replace-at-test' }, 'replace-at-test')
    ),
    'users/u1'
)

const OLD: Doc = { name: 'Office', load: { method: 'DENSITY', density: 2 } }
const POWER: Load = { method: 'POWER', power: 300 }

/** The write for `load` replaced by POWER: the new keys, then the dropped one. */
const replacedLoadArgs = (power: number) => [
    new FieldPath('load', 'method'),
    'POWER',
    new FieldPath('load', 'power'),
    power,
    new FieldPath('load', 'density'),
    deleteField(),
]

describe('replaceAt', () => {
    let store: FirestateStore
    let h: Harness

    beforeEach(() => {
        vi.clearAllMocks()
        vi.spyOn(console, 'error').mockImplementation(() => {})
        vi.spyOn(console, 'warn').mockImplementation(() => {})
        // autosave: 0 → every write is driven by sync(), so the order of
        // edits, snapshots, and commits is deterministic.
        store = createStore({ firestore: {} as never, autosave: 0 })
        h = createHarness()
    })

    const onPushUndo = (
        undo: () => void,
        redo: () => void,
        options?: UpdateOptions
    ) => store.undoManager.push({ undo, redo, groupId: options?.undoGroupId })

    /**
     * One API over both handle kinds. A document reads and writes its own
     * fields; a collection reads and writes document `X`, so its paths start
     * with `'X'`.
     */
    const subscriptions = {
        document: () => {
            const sub = createDocumentSubscription({
                store,
                definition: docDef,
                docId: 'd1',
                collectionPath: 'docs',
                onPushUndo,
            })
            sub.load()
            const handle = () => sub.getHandle()
            return {
                handle,
                fireSnapshot: (data: object) => h.fireDocConfirmed(data),
                update: ((diff, options) =>
                    handle().update(
                        diff,
                        options
                    )) as DocumentHandle<Doc>['update'],
                replaceAt: ((path, value, options) =>
                    handle().replaceAt(
                        path,
                        value,
                        options
                    )) as DocumentHandle<Doc>['replaceAt'],
                data: () => sub.getState().data,
                state: () => sub.getState(),
                isSynced: () => sub.getState().isSynced,
                sync: () => sub.sync(),
                /** The field paths and values the sync wrote. */
                syncArgs: async () => {
                    const p = sub.sync()
                    await h.flushMicrotasks()
                    const commit = h.pendingCommits()[0]!
                    expect(commit.kind).toBe('update')
                    h.resolveNextCommit()
                    await p
                    return commit.fieldArgs
                },
            }
        },
        collection: () => {
            const sub = createCollectionSubscription({
                store,
                definition: itemsDef,
                collectionPath: 'items',
                onPushUndo,
            })
            sub.load()
            const handle = () => sub.getHandle()
            return {
                fireSnapshot: (data: object) =>
                    h.fireCollectionSnapshot({ X: data }),
                update: ((diff, options) =>
                    handle().update(
                        { X: diff },
                        options
                    )) as DocumentHandle<Doc>['update'],
                replaceAt: ((path, value, options) =>
                    handle().replaceAt(
                        ['X', ...path] as never,
                        value as never,
                        options
                    )) as DocumentHandle<Doc>['replaceAt'],
                data: () => {
                    const { id: _id, ...item } = sub.getState().data.X ?? {}
                    return item as Doc
                },
                state: () => sub.getState(),
                isSynced: () => sub.getState().isSynced,
                sync: () => sub.sync(),
                syncArgs: async () => {
                    const p = sub.sync()
                    await h.flushMicrotasks()
                    const commit = h.pendingCommits()[0]!
                    expect(commit.kind).toBe('batch')
                    expect(commit.ops).toHaveLength(1)
                    const [op] = commit.ops!
                    expect(op!.type).toBe('update')
                    expect((op!.ref as { id: string }).id).toBe('X')
                    h.resolveNextCommit()
                    await p
                    return op!.fieldArgs
                },
            }
        },
    }

    describe.each(Object.keys(subscriptions) as (keyof typeof subscriptions)[])(
        'on a %s',
        (kind) => {
            const subscribe = (initial: object = OLD) => {
                const sub = subscriptions[kind]()
                sub.fireSnapshot(initial)
                return sub
            }

            it('replaces the field locally and writes deleteField() for the dropped key only', async () => {
                const sub = subscribe()

                sub.replaceAt(['load'], POWER)

                expect(sub.data()).toEqual({ name: 'Office', load: POWER })
                expect(sub.isSynced()).toBe(false)
                expect(await sub.syncArgs()).toEqual(replacedLoadArgs(300))
            })

            it('leaves update() a merge', async () => {
                const sub = subscribe()

                sub.update({ load: { method: 'POWER', power: 300 } })

                expect(sub.data()?.load).toEqual({
                    method: 'POWER',
                    power: 300,
                    density: 2,
                })
            })

            it('replaces a nested field and leaves its siblings', async () => {
                const heating = { infiltration: { method: 'ACH', ach: 1 } }
                const sub = subscribe({
                    ...OLD,
                    requirements: {
                        COOLING: { infiltration: { method: 'ACH', ach: 0.5 } },
                        HEATING: heating,
                    },
                })
                const before = sub.data()

                sub.replaceAt(['requirements', 'COOLING', 'infiltration'], {
                    method: 'FLOW_RATE',
                    flowRate: 50,
                })

                const after = sub.data()
                expect(after?.requirements).toEqual({
                    COOLING: {
                        infiltration: { method: 'FLOW_RATE', flowRate: 50 },
                    },
                    HEATING: heating,
                })
                // Untouched siblings keep their identity.
                expect(after?.requirements?.HEATING).toBe(
                    before?.requirements?.HEATING
                )
                expect(after?.load).toBe(before?.load)
                expect(await sub.syncArgs()).toEqual([
                    new FieldPath(
                        'requirements',
                        'COOLING',
                        'infiltration',
                        'method'
                    ),
                    'FLOW_RATE',
                    new FieldPath(
                        'requirements',
                        'COOLING',
                        'infiltration',
                        'flowRate'
                    ),
                    50,
                    new FieldPath(
                        'requirements',
                        'COOLING',
                        'infiltration',
                        'ach'
                    ),
                    deleteField(),
                ])
            })

            it('copies the value, so the caller keeps ownership of it', () => {
                const sub = subscribe()
                const value = { nested: { a: 1 }, list: [{ b: 2 }] }

                sub.replaceAt(['obj'], value)

                const obj = sub.data()?.obj as typeof value
                expect(obj).toEqual(value)
                expect(obj.nested).not.toBe(value.nested)
                expect(obj.list[0]).not.toBe(value.list[0])
                // State is frozen outside production; the caller's objects
                // are not.
                expect(Object.isFrozen(value.nested)).toBe(false)
                expect(Object.isFrozen(value.list[0])).toBe(false)
            })

            it('restores the replaced value on undo and the replacement on redo', async () => {
                const sub = subscribe()
                sub.replaceAt(['load'], POWER)

                await store.undoManager.undo()
                expect(sub.data()).toEqual(OLD)
                // Back to the server state: the sync writes nothing.
                await sub.sync()
                expect(h.commitCount()).toBe(0)
                expect(sub.isSynced()).toBe(true)

                await store.undoManager.redo()
                expect(sub.data()).toEqual({ name: 'Office', load: POWER })
                expect(await sub.syncArgs()).toEqual(replacedLoadArgs(300))
            })

            it('writes the old variant back when a synced replacement is undone', async () => {
                const sub = subscribe()
                sub.replaceAt(['load'], POWER)
                await sub.syncArgs()
                sub.fireSnapshot({ name: 'Office', load: POWER })
                expect(sub.isSynced()).toBe(true)

                await store.undoManager.undo()

                expect(sub.data()).toEqual(OLD)
                expect(await sub.syncArgs()).toEqual([
                    new FieldPath('load', 'method'),
                    'DENSITY',
                    new FieldPath('load', 'density'),
                    2,
                    new FieldPath('load', 'power'),
                    deleteField(),
                ])
            })

            it('records no undo entry with undoable: false, and groups with undoGroupId', async () => {
                const sub = subscribe()

                sub.replaceAt(['load'], POWER, { undoable: false })
                expect(store.undoManager.canUndo).toBe(false)

                sub.update({ name: 'Lab' }, { undoGroupId: 'g' })
                sub.replaceAt(
                    ['load'],
                    { method: 'DENSITY', density: 7 },
                    { undoGroupId: 'g' }
                )
                await store.undoManager.undo()
                expect(sub.data()).toEqual({ name: 'Office', load: POWER })
            })

            it('is a no-op when the value equals the current one', () => {
                const sub = subscribe()
                const before = sub.state()

                sub.replaceAt(['load'], { method: 'DENSITY', density: 2 })

                expect(sub.state()).toBe(before)
                expect(sub.isSynced()).toBe(true)
                expect(store.undoManager.canUndo).toBe(false)
            })

            it('applies a merge after a replace onto the replacement', async () => {
                const sub = subscribe()

                sub.replaceAt(['load'], POWER)
                sub.update({ load: { power: 400 } })

                expect(sub.data()?.load).toEqual({
                    method: 'POWER',
                    power: 400,
                })
                expect(await sub.syncArgs()).toEqual(replacedLoadArgs(400))
            })

            it('drops an earlier merged key when a replace follows it', async () => {
                const sub = subscribe()

                sub.update({ load: { density: 5 } })
                sub.replaceAt(['load'], POWER)

                expect(sub.data()?.load).toEqual(POWER)
                expect(await sub.syncArgs()).toEqual(replacedLoadArgs(300))
            })

            it('keeps a remote sibling edit that arrives while the replace is pending', async () => {
                const sub = subscribe()
                sub.replaceAt(['load'], POWER)

                sub.fireSnapshot({ ...OLD, name: 'Remote' })

                expect(sub.data()).toEqual({ name: 'Remote', load: POWER })
                // The write leaves `name` to the server.
                expect(await sub.syncArgs()).toEqual(replacedLoadArgs(300))
            })

            it('keeps a key added remotely inside the replaced map', async () => {
                const sub = subscribe()
                sub.replaceAt(['load'], POWER)

                sub.fireSnapshot({
                    ...OLD,
                    load: { method: 'DENSITY', density: 2, note: 'remote' },
                })

                // The new key is not one the replacement removed, so it
                // survives locally and the write does not delete it.
                expect(sub.data()?.load).toEqual({ ...POWER, note: 'remote' })
                expect(await sub.syncArgs()).toEqual(replacedLoadArgs(300))
            })

            it('deletes a removed key that a remote edit changed', async () => {
                const sub = subscribe()
                sub.replaceAt(['load'], POWER)

                sub.fireSnapshot({
                    ...OLD,
                    load: { method: 'DENSITY', density: 9 },
                })

                // The local switch removed `density` explicitly, so the
                // deletion wins over the remote value.
                expect(sub.data()?.load).toEqual(POWER)
                expect(await sub.syncArgs()).toEqual(replacedLoadArgs(300))
            })

            it('writes an empty map that replaces null', async () => {
                const sub = subscribe({ ...OLD, obj: null })

                sub.replaceAt(['obj'], {})

                expect(sub.data()?.obj).toEqual({})
                expect(await sub.syncArgs()).toEqual([new FieldPath('obj'), {}])
            })

            it('writes an empty map inside a replacement, and through undo and redo', async () => {
                const sub = subscribe({ ...OLD, obj: { old: 1 } })

                sub.replaceAt(['obj'], { empty: {} })
                expect(sub.data()?.obj).toEqual({ empty: {} })

                await store.undoManager.undo()
                expect(sub.data()?.obj).toEqual({ old: 1 })
                await store.undoManager.redo()
                expect(sub.data()?.obj).toEqual({ empty: {} })

                expect(await sub.syncArgs()).toEqual([
                    new FieldPath('obj', 'empty'),
                    {},
                    new FieldPath('obj', 'old'),
                    deleteField(),
                ])
            })

            it('empties a map by deleting each of its keys', async () => {
                const sub = subscribe({ ...OLD, obj: { a: 1, b: 2 } })

                sub.replaceAt(['obj'], {})

                expect(sub.data()?.obj).toEqual({})
                expect(await sub.syncArgs()).toEqual([
                    new FieldPath('obj', 'a'),
                    deleteField(),
                    new FieldPath('obj', 'b'),
                    deleteField(),
                ])
            })

            it('keeps a Date as a Date in state and in the write', async () => {
                const sub = subscribe()
                const when = new Date('2026-01-02T03:04:05Z')

                sub.replaceAt(['when'], when)
                sub.replaceAt(['obj'], { at: when, list: [when] })

                const data = sub.data()!
                const obj = data.obj as { at: Date; list: Date[] }
                expect(data.when).toBeInstanceOf(Date)
                expect(data.when?.getTime()).toBe(when.getTime())
                expect(obj.at).toBeInstanceOf(Date)
                expect(obj.list[0]).toBeInstanceOf(Date)

                const args = (await sub.syncArgs())!
                expect(args).toEqual([
                    new FieldPath('when'),
                    when,
                    new FieldPath('obj', 'at'),
                    when,
                    new FieldPath('obj', 'list'),
                    [when],
                ])
                expect(args[1]).toBeInstanceOf(Date)
                expect(args[3]).toBeInstanceOf(Date)
                expect((args[5] as Date[])[0]).toBeInstanceOf(Date)
            })

            it('keeps a DocumentReference by identity in state, the write, and undo/redo', async () => {
                const sub = subscribe()

                sub.replaceAt(['owner'], ownerRef)
                sub.replaceAt(['owners'], [ownerRef])
                sub.replaceAt(['obj'], { ref: ownerRef })

                const read = () => {
                    const data = sub.data()!
                    return {
                        owner: data.owner,
                        owners: data.owners,
                        ref: (data.obj as { ref: unknown } | undefined)?.ref,
                    }
                }
                expect(read().owner).toBe(ownerRef)
                expect(read().owners?.[0]).toBe(ownerRef)
                expect(read().ref).toBe(ownerRef)

                await store.undoManager.undo()
                await store.undoManager.undo()
                expect(read().owners).toBeUndefined()
                await store.undoManager.redo()
                expect(read().owners?.[0]).toBe(ownerRef)
                await store.undoManager.redo()

                const args = (await sub.syncArgs())!
                expect(args).toHaveLength(6)
                expect(args[0]).toEqual(new FieldPath('owner'))
                expect(args[2]).toEqual(new FieldPath('owners'))
                expect(args[4]).toEqual(new FieldPath('obj', 'ref'))
                expect(args[1]).toBe(ownerRef)
                expect((args[3] as unknown[])[0]).toBe(ownerRef)
                expect(args[5]).toBe(ownerRef)
            })

            it('throws for undefined or a FieldValue as the whole value', () => {
                const sub = subscribe()
                const before = sub.state()

                for (const value of [
                    undefined,
                    deleteField(),
                    serverTimestamp(),
                ]) {
                    expect(() =>
                        sub.replaceAt(['obj'], value as never)
                    ).toThrow(/replaceAt\(\) needs a complete value/)
                }
                expect(sub.state()).toBe(before)
                expect(store.undoManager.canUndo).toBe(false)
            })

            it('writes a sentinel inside a map', async () => {
                const sub = subscribe()

                sub.replaceAt(['obj'], { at: serverTimestamp(), n: 1 })

                expect(await sub.syncArgs()).toEqual([
                    new FieldPath('obj', 'at'),
                    serverTimestamp(),
                    new FieldPath('obj', 'n'),
                    1,
                ])
            })

            it('throws for a path without a field', () => {
                const sub = subscribe()

                expect(() =>
                    sub.replaceAt([] as never, POWER as never)
                ).toThrow(/replaceAt\(\) needs a path/)
                expect(() =>
                    sub.replaceAt([''] as never, POWER as never)
                ).toThrow(/replaceAt\(\) needs a path/)
            })
        }
    )

    it('throws for a sparse path on a document', () => {
        const sub = subscriptions.document()
        sub.fireSnapshot(OLD)
        const holeFirst = [, 'load']
        const holeLast = ['load', 'method']
        delete holeLast[1]

        for (const path of [holeFirst, holeLast]) {
            expect(() =>
                sub.handle().replaceAt(path as never, POWER as never)
            ).toThrow(/replaceAt\(\) needs a path/)
        }
        expect(sub.isSynced()).toBe(true)
    })

    it('throws for a sparse path on a collection', () => {
        const sub = createCollectionSubscription({
            store,
            definition: itemsDef,
            collectionPath: 'items',
            onPushUndo,
        })
        sub.load()
        h.fireCollectionSnapshot({ X: OLD })
        const path = ['X', , 'load']

        expect(() =>
            sub.getHandle().replaceAt(path as never, POWER as never)
        ).toThrow(/the document id, then the field/)
        expect(sub.getState().isSynced).toBe(true)
    })

    it('ignores a collection document id that is only an inherited name', () => {
        const sub = createCollectionSubscription({
            store,
            definition: itemsDef,
            collectionPath: 'items',
            onPushUndo,
        })
        sub.load()
        h.fireCollectionSnapshot({ X: OLD })

        for (const id of [
            'toString',
            'constructor',
            'hasOwnProperty',
            '__proto__',
        ]) {
            sub.getHandle().replaceAt([id, 'load'], POWER)
            expect(console.warn).toHaveBeenCalledWith(
                expect.stringContaining(
                    `replaceAt() on items/${id} was ignored`
                )
            )
        }

        expect(Object.keys(sub.getState().data)).toEqual(['X'])
        expect(sub.getState().isSynced).toBe(true)
        expect(store.undoManager.canUndo).toBe(false)
    })

    it('ignores a document replaceAt before there is data', () => {
        const sub = subscriptions.document()

        sub.replaceAt(['load'], POWER)

        expect(sub.data()).toBeUndefined()
        expect(sub.isSynced()).toBe(true)
    })

    it('ignores a collection replaceAt for a document it does not hold', () => {
        const sub = createCollectionSubscription({
            store,
            definition: itemsDef,
            collectionPath: 'items',
            onPushUndo,
        })
        sub.load()
        h.fireCollectionSnapshot({ X: OLD })

        sub.getHandle().replaceAt(['Y', 'load'], POWER)

        expect(Object.keys(sub.getState().data)).toEqual(['X'])
        expect(sub.getState().isSynced).toBe(true)
        expect(console.warn).toHaveBeenCalledWith(
            expect.stringContaining('replaceAt() on items/Y was ignored')
        )
        expect(() =>
            sub.getHandle().replaceAt(['X'] as never, POWER as never)
        ).toThrow(/the document id, then the field/)
    })
})

interface TypedDoc {
    name: string
    load?: Load
    requirements?: Record<
        'COOLING' | 'HEATING',
        { infiltration?: Infiltration }
    >
    rows?: { x: number }[]
    at?: Timestamp
    pair?: [string, number]
    meta?: { by: string; at: Timestamp }
    extra?: unknown
    bag?: Record<string, unknown>
    stamp?: Timestamp | FieldValue
    when?: Date
    owner?: DocumentReference
}

interface Note {
    text: string
}

/**
 * Compile-only (never called): `replaceAt` takes a complete value of the
 * field's type, including a union-typed one, and rejects anything else.
 * `update()` keeps its merge-diff type.
 */
const typeChecks = (
    doc: DocumentHandle<TypedDoc>,
    col: CollectionHandle<TypedDoc>,
    untyped: DocumentHandle<FirestoreObject>,
    next: Load,
    path: DocumentFieldPath<TypedDoc>,
    ts: Timestamp,
    ref: DocumentReference,
    unknownValue: unknown,
    note: Note
) => {
    // Literals and a union-typed value.
    doc.replaceAt(['load'], { method: 'POWER', power: 300 })
    doc.replaceAt(['load'], next)
    doc.replaceAt(['load'], next, { undoable: false, undoGroupId: 'g' })
    doc.replaceAt(['requirements', 'COOLING', 'infiltration'], {
        method: 'FLOW_RATE',
        flowRate: 50,
    })
    col.replaceAt(['X', 'load'], { method: 'POWER', power: 300 })
    col.replaceAt(['X', 'requirements', 'HEATING'], {
        infiltration: { method: 'ACH', ach: 1 },
    })
    // Arrays, tuples, and sentinels inside the value.
    doc.replaceAt(['rows'], [{ x: 1 }])
    doc.replaceAt(['pair'], ['a', 1])
    doc.replaceAt(['meta'], { by: 'me', at: serverTimestamp() })
    // An untyped document takes any path and any complete value.
    untyped.replaceAt(['a', 'b', 'c'], { anything: 1 })
    untyped.replaceAt(['a'], { at: serverTimestamp() })
    // A field typed `unknown` takes any complete value, with sentinels inside
    // a map.
    doc.replaceAt(['extra'], { at: serverTimestamp(), list: [1] })
    doc.replaceAt(['extra'], 'text')
    doc.replaceAt(['extra'], null)
    doc.replaceAt(['extra'], ts)
    doc.replaceAt(['extra'], new Date())
    doc.replaceAt(['extra'], ref)
    doc.replaceAt(['extra'], [1, 'a'])
    doc.replaceAt(['extra'], vector([1, 2]))
    doc.replaceAt(['extra'], note)
    doc.replaceAt(['bag', 'k'], { at: serverTimestamp() })
    // Firestore value types are complete values.
    doc.replaceAt(['stamp'], ts)
    doc.replaceAt(['when'], new Date())
    doc.replaceAt(['owner'], ref)
    void path

    // Not rejected: TypeScript checks for another variant's keys only in a
    // fresh object literal, not in a variable or a spread.
    const stale = { method: 'POWER' as const, power: 1, density: 2 }
    doc.replaceAt(['load'], stale)
    doc.replaceAt(['load'], { ...stale })

    // @ts-expect-error `power` must be a number
    doc.replaceAt(['load'], { method: 'POWER', power: 'high' })
    // @ts-expect-error a POWER load needs `power`
    doc.replaceAt(['load'], { method: 'POWER' })
    // @ts-expect-error `method` must be a known variant
    doc.replaceAt(['load'], { method: 'OTHER', power: 1 })
    // @ts-expect-error `density` belongs to the other variant
    doc.replaceAt(['load'], { method: 'POWER', power: 1, density: 2 })
    // @ts-expect-error `power` must be a number, in a collection too
    col.replaceAt(['X', 'load'], { method: 'POWER', power: 'high' })
    // @ts-expect-error not a field
    doc.replaceAt(['lod'], next)
    // @ts-expect-error `density` is not on every variant of `load`
    doc.replaceAt(['load', 'density'], 3)
    // @ts-expect-error a path does not step into an array
    doc.replaceAt(['rows', '0'], { x: 1 })
    // @ts-expect-error the path needs a field
    doc.replaceAt([], next)
    // @ts-expect-error a collection path needs a field after the document id
    col.replaceAt(['X'], { name: 'a' })
    // @ts-expect-error not a complete value; delete with update()
    doc.replaceAt(['load'], undefined)
    // @ts-expect-error not a complete value; delete with update()
    doc.replaceAt(['load'], deleteField())
    // @ts-expect-error a tuple keeps its length
    doc.replaceAt(['pair'], ['a'])

    // No `undefined` and no bare FieldValue as the whole value, for any field.
    // @ts-expect-error not a complete value
    doc.replaceAt(['extra'], undefined)
    // @ts-expect-error not a complete value
    doc.replaceAt(['extra'], deleteField())
    // @ts-expect-error not a complete value
    doc.replaceAt(['extra'], serverTimestamp())
    // @ts-expect-error an `unknown` value may be undefined
    doc.replaceAt(['extra'], unknownValue)
    // @ts-expect-error not a complete value
    doc.replaceAt(['bag', 'k'], deleteField())
    // @ts-expect-error not a complete value, even if the field allows one
    doc.replaceAt(['stamp'], serverTimestamp())
    // @ts-expect-error not a complete value
    untyped.replaceAt(['a'], undefined)
    // @ts-expect-error not a complete value
    untyped.replaceAt(['a'], deleteField())
    // @ts-expect-error not a complete value
    col.replaceAt(['X', 'extra'], serverTimestamp())

    // update() still takes a merge diff, not a path.
    doc.update({ load: { method: 'POWER' } })
    // @ts-expect-error update() takes no path
    doc.update(['load'], next)
}
void typeChecks
