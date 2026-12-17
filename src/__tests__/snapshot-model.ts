/**
 * Test-only model of one document `X` on a Firestore server, read through a
 * document or a collection subscription. Firestore raises a snapshot for each
 * change of the listener's view, in order, and delivers it later. The steps let
 * a test write down the exact order of events: what the user does, which write
 * the server accepts or rejects (always the oldest), what another client does,
 * and when the next raised snapshot is delivered.
 *
 * The test file must mock `firebase/firestore` with `buildFirestoreMock`.
 */
import { assert, expect } from 'vitest'
import { FieldPath } from 'firebase/firestore'
import type { CommitRecord, Harness } from './test-harness'
import { createCollectionSubscription } from '../core/collection'
import { createDocumentSubscription } from '../core/document'
import type { FirestateStore } from '../core/store'
import { defineCollection, defineDocument } from '../registry/schema'

export interface Data {
    f: string
    g: number
}

type Stored = Data | null

/** `A0` for `{ f: 'A', g: 0 }`, `-` for a missing document. */
const show = (stored: Stored | undefined) =>
    stored ? `${stored.f}${stored.g}` : '-'

/** What a write sends: changed fields, `set A0`, or `delete`. */
const describeWrite = (commit: CommitRecord) => {
    const [op] = commit.ops ?? [{ type: commit.kind, ...commit }]
    assert(op)
    if (op.type === 'delete') return 'delete'
    if (op.type === 'set') return `set ${show(op.data as Data)}`
    const fields: Record<string, unknown> = {}
    const args = op.fieldArgs ?? []
    for (let i = 0; i < args.length; i += 2) {
        const name = ['f', 'g'].find((key) =>
            (args[i] as FieldPath).isEqual(new FieldPath(key))
        )
        assert(name)
        fields[name] = args[i + 1]
    }
    return fields as Partial<Data>
}

const apply = (stored: Stored, commit: CommitRecord): Stored | 'not-found' => {
    const write = describeWrite(commit)
    if (write === 'delete') return null
    if (typeof write === 'object') {
        return stored ? { ...stored, ...write } : 'not-found'
    }
    const { f, g } = (commit.ops?.[0]?.data ?? commit.data) as Data
    return { f, g }
}

export const openModel = (
    kind: 'document' | 'collection',
    store: FirestateStore,
    h: Harness
) => {
    const options = {
        store,
        onPushUndo: (undo: () => void, redo: () => void) =>
            store.undoManager.push({ undo, redo }),
    }
    const sub =
        kind === 'document'
            ? createDocumentSubscription({
                  ...options,
                  definition: defineDocument<Data>({
                      collection: 'docs',
                      id: 'X',
                  }),
              })
            : createCollectionSubscription({
                  ...options,
                  definition: defineCollection<Data>({ path: 'docs' }),
              })
    sub.load()

    let server: Stored = { f: 'A', g: 0 }
    const raised: Stored[] = []
    const fire = (data: Stored) =>
        kind === 'document'
            ? h.fireDocSnapshot(data)
            : h.fireCollectionSnapshot(data ? { X: data } : {})
    fire(server)
    let lastView = show(server)

    const settle = async () => {
        for (let i = 0; i < 5; i++) await h.flushMicrotasks()
        const view = h.pendingCommits().reduce<Stored>((shown, commit) => {
            const next = apply(shown, commit)
            return next === 'not-found' ? shown : next
        }, server)
        if (show(view) === lastView) return
        lastView = show(view)
        raised.push(view)
    }
    const state = () => {
        const { data, isSynced, error } = sub.getState()
        const shown =
            kind === 'document'
                ? (data as Data | undefined)
                : (data as Record<string, Data>).X
        return { view: show(shown), isSynced, hasError: error !== undefined }
    }

    const steps = {
        edit: (diff: Partial<Data>) => {
            const handle = sub.getHandle() as { update: (diff: object) => void }
            handle.update(kind === 'document' ? diff : { X: diff })
        },
        remove: () => {
            const handle = sub.getHandle()
            if ('remove' in handle) handle.remove('X')
            else handle.delete()
        },
        undo: () => store.undoManager.undo(),
        redo: () => store.undoManager.redo(),
        /** Returns what the write sends, or undefined when nothing is sent. */
        save: async () => {
            const count = h.commitCount()
            void sub.sync()
            await settle()
            const write = h.pendingCommits().at(-1)
            return h.commitCount() > count && write
                ? describeWrite(write)
                : undefined
        },
        /** The server fails an update of a missing document by itself. */
        accept: async () => {
            const [commit] = h.pendingCommits()
            assert(commit)
            const next = apply(server, commit)
            if (next === 'not-found') {
                h.rejectNextCommit('not-found')
            } else {
                server = next
                h.resolveNextCommit()
            }
            await settle()
        },
        reject: async () => {
            h.rejectNextCommit('permission-denied')
            await settle()
        },
        /** Another client changes or deletes the document. */
        remoteEdit: async (diff: Partial<Data>) => {
            assert(server)
            server = { ...server, ...diff }
            await settle()
        },
        remoteDelete: async () => {
            server = null
            await settle()
        },
        /** Deliver the oldest raised snapshot, which must show `expected`. */
        deliver: (expected: string) => {
            const next = raised.shift()
            expect(next === undefined ? 'none' : show(next)).toBe(expected)
            if (next !== undefined) fire(next)
        },
        /** Wait until Firestore has delivered everything it raised. */
        nextTasks: async () => {
            for (let i = 0; i < 3; i++) {
                await new Promise((resolve) => setTimeout(resolve))
            }
        },
    }
    /** Accept and deliver all that is left, and save until nothing is sent. */
    const finish = async () => {
        for (let round = 0; round < 10; round++) {
            while (h.pendingCommits().length) await steps.accept()
            for (const next of raised.splice(0)) fire(next)
            await steps.nextTasks()
            if (!(await steps.save())) break
        }
        return { ...state(), server: show(server) }
    }
    return { ...steps, state, finish, stop: sub.stop }
}
