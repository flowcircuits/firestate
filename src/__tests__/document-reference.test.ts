import { vi, describe, it, expect, beforeEach, afterAll, assert } from 'vitest'

vi.mock('firebase/firestore', async () => {
    const actual =
        await vi.importActual<typeof import('firebase/firestore')>(
            'firebase/firestore'
        )
    const { buildFirestoreMock } = await import('./test-harness')
    return buildFirestoreMock(actual as unknown as Record<string, unknown>)
})

import { deleteApp, initializeApp } from 'firebase/app'
import { FieldPath, type DocumentReference } from 'firebase/firestore'
import type { CollectionHandle, DocumentHandle } from '../types'
import { createHarness, type Harness } from './test-harness'
import { createCollectionSubscription } from '../core/collection'
import { createDocumentSubscription } from '../core/document'
import { defineCollection, defineDocument } from '../registry/schema'
import { createStore, type FirestateStore } from '../core/store'
import { deepClone } from '../utils/diff'

// The harness mocks doc(), so these references come from the real SDK. A mock
// with `.isEqual` would hide the problem.
const { doc, getFirestore, terminate } =
    await vi.importActual<typeof import('firebase/firestore')>(
        'firebase/firestore'
    )

interface Task {
    name: string
    owner: DocumentReference
    links: { parent: DocumentReference; others: DocumentReference[] }
}

const taskDef = defineDocument<Task>({ collection: 'tasks', id: 't1' })
const tasksDef = defineCollection<Task>({ path: 'tasks' })

const app = initializeApp({ projectId: 'demo-firestate' }, 'doc-ref-sync')
const firestore = getFirestore(app)

let store: FirestateStore
let h: Harness
let stop = () => {}

beforeEach(() => {
    vi.clearAllMocks()
    store = createStore({ firestore: {} as never, autosave: 0 })
    h = createHarness()
    stop = () => {}
    return () => stop()
})

afterAll(async () => {
    await terminate(firestore)
    await deleteApp(app)
})

/** A server copy of the task. Each snapshot decodes new references. */
const serverTask = (name: string): Task => ({
    name,
    owner: doc(firestore, 'users/u1'),
    links: {
        parent: doc(firestore, 'tasks/t0'),
        others: [doc(firestore, 'tasks/t2')],
    },
})

describe('deepClone of a DocumentReference', () => {
    it('copies the record but keeps the reference instance', () => {
        const ref = doc(firestore, 'users/u1')
        expect('isEqual' in ref).toBe(false)
        const record = { name: 'A', owner: ref, links: [{ to: ref }] }
        const cloned = deepClone(record)

        expect(cloned).not.toBe(record)
        expect(cloned.links[0]).not.toBe(record.links[0])
        expect(cloned.name).toBe('A')
        expect(cloned.owner).toBe(ref)
        expect(cloned.links[0]?.to).toBe(ref)
    })

    it('keeps a converter and application properties', () => {
        const converter = {
            toFirestore: (data: object) => data,
            fromFirestore: () => ({}),
        }
        const ref = Object.assign(
            doc(firestore, 'users/u1').withConverter(converter),
            { label: 'owner' }
        )
        const cloned = deepClone({ owner: ref })

        expect(cloned.owner).toBe(ref)
        expect(cloned.owner.converter).toBe(converter)
        expect(cloned.owner.label).toBe('owner')
    })
})

describe('documents that hold a DocumentReference', () => {
    it('a document update writes only the changed sibling field', async () => {
        const sub = createDocumentSubscription({ store, definition: taskDef })
        stop = sub.stop
        sub.load()
        const task = serverTask('A')
        h.fireDocSnapshot(task)

        const handle = sub.getHandle() as DocumentHandle<Task>
        handle.update({ name: 'B' })
        const saved = sub.sync()
        await h.flushMicrotasks()

        const [commit] = h.pendingCommits()
        assert(commit)
        expect(commit.kind).toBe('update')
        expect(commit.fieldArgs).toEqual([new FieldPath('name'), 'B'])

        h.resolveNextCommit()
        await saved
        h.fireDocConfirmed(serverTask('B'))
        expect(sub.getState()).toMatchObject({
            isSynced: true,
            error: undefined,
        })
        await sub.sync()
        expect(h.commitCount()).toBe(1)
    })

    it('a collection update writes only the changed sibling field', async () => {
        const sub = createCollectionSubscription({
            store,
            definition: tasksDef,
        })
        stop = sub.stop
        sub.load()
        h.fireCollectionSnapshot({ t1: serverTask('A'), t2: serverTask('Z') })

        const handle = sub.getHandle() as CollectionHandle<Task>
        handle.update({ t1: { name: 'B' } })
        const saved = sub.sync()
        await h.flushMicrotasks()

        const [commit] = h.pendingCommits()
        assert(commit)
        expect(commit.ops).toHaveLength(1)
        expect(commit.ops?.[0]).toMatchObject({
            type: 'update',
            ref: { id: 't1' },
        })
        expect(commit.ops?.[0]?.fieldArgs).toEqual([new FieldPath('name'), 'B'])

        h.resolveNextCommit()
        await saved
        h.fireCollectionSnapshot({ t1: serverTask('B'), t2: serverTask('Z') })
        expect(sub.getState()).toMatchObject({
            isSynced: true,
            error: undefined,
        })
        await sub.sync()
        expect(h.commitCount()).toBe(1)
    })
})
