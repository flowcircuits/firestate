/**
 * Seeded random sequences of edits, undos, deletes, saves, late snapshots,
 * rejections, and other clients' changes. Every sequence must end on what the
 * user last asked for, judged by a plain model of the user's own actions that
 * never sees a snapshot.
 *
 * Replay or widen a run, also on another version of the code:
 *
 *     git checkout origin/master -- src/core src/utils   # optional
 *     SEED_FROM=5000 SEED_COUNT=1000 pnpm vitest run random-sequences
 */
import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest'

vi.mock('firebase/firestore', async () => {
    const actual =
        await vi.importActual<typeof import('firebase/firestore')>(
            'firebase/firestore'
        )
    const { buildFirestoreMock } = await import('./test-harness')
    return buildFirestoreMock(actual as unknown as Record<string, unknown>)
})

import { FieldPath } from 'firebase/firestore'
import { createHarness, type BatchOp, type CommitRecord } from './test-harness'
import {
    createSnapshotQueue,
    installTaskQueue,
    runAllTasks,
    uninstallTaskQueue,
} from './snapshot-model'
import { createCollectionSubscription } from '../core/collection'
import { createDocumentSubscription } from '../core/document'
import { createStore } from '../core/store'
import { defineCollection, defineDocument } from '../registry/schema'

interface Data {
    f?: number
    g?: number
}
type Docs = Record<string, Data>
type Field = keyof Data

const FIELDS = ['f', 'g'] as const
const FROM = Number(process.env.SEED_FROM ?? 0)
const COUNT = Number(process.env.SEED_COUNT ?? 80)

const createRandom = (seed: number) => () => {
    seed = (seed * 1664525 + 1013904223) >>> 0
    return seed / 2 ** 32
}

const opsOf = (commit: CommitRecord): BatchOp[] =>
    commit.ops ?? [{ ...commit, type: commit.kind } as BatchOp]

const idOf = (op: BatchOp) => (op.ref as { id: string }).id

/** The documents after `commit`, or undefined when an update has no target. */
const apply = (docs: Docs, commit: CommitRecord): Docs | undefined => {
    const next = { ...docs }
    for (const op of opsOf(commit)) {
        const id = idOf(op)
        if (op.type === 'delete') {
            delete next[id]
        } else if (op.type === 'set') {
            const { f, g } = op.data as Data
            next[id] = { f, g }
        } else {
            const doc = next[id]
            if (!doc) return undefined
            const changed = { ...doc }
            const args = op.fieldArgs ?? []
            for (let i = 0; i < args.length; i += 2) {
                const field = FIELDS.find((name) =>
                    (args[i] as FieldPath).isEqual(new FieldPath(name))
                )
                if (field) changed[field] = args[i + 1] as number
            }
            next[id] = changed
        }
    }
    return next
}

const serialize = (docs: Docs) =>
    JSON.stringify(
        Object.entries(docs)
            .map(([id, { f, g }]) => [id, f, g])
            .sort()
    )

interface Options {
    saveEachEdit?: boolean
    deletes?: boolean
    rejects?: boolean
    remoteEdits?: boolean
    remoteDeletes?: boolean
}

const run = async (
    kind: 'document' | 'collection',
    seed: number,
    options: Options
) => {
    const random = createRandom(seed * 7919)
    const h = createHarness()
    const store = createStore({ firestore: {} as never, autosave: 0 })
    const shared = {
        store,
        onPushUndo: (undo: () => void, redo: () => void) =>
            store.undoManager.push({ undo, redo }),
    }
    const sub =
        kind === 'document'
            ? createDocumentSubscription({
                  ...shared,
                  definition: defineDocument<Data & object>({
                      collection: 'docs',
                      id: 'X',
                  }),
              })
            : createCollectionSubscription({
                  ...shared,
                  definition: defineCollection<Data & object>({ path: 'docs' }),
              })
    sub.load()

    const ids = kind === 'document' ? ['X'] : ['X', 'Y']
    let server: Docs = Object.fromEntries(ids.map((id) => [id, { f: 0, g: 0 }]))
    const fire = (docs: Docs) =>
        kind === 'document'
            ? h.fireDocSnapshot(docs.X ?? null)
            : h.fireCollectionSnapshot(docs)
    const snapshots = createSnapshotQueue(fire)
    const shown = (): Docs => {
        const { data } = sub.getState()
        if (kind === 'collection') return data as Docs
        return data ? { X: data as Data } : {}
    }
    let lastView = serialize(server)
    const raise = () => {
        const view = h
            .pendingCommits()
            .reduce((docs, commit) => apply(docs, commit) ?? docs, server)
        if (serialize(view) === lastView) return
        lastView = serialize(view)
        snapshots.raise(view)
    }
    const flush = async () => {
        for (let i = 0; i < 6; i++) await h.flushMicrotasks()
    }
    const save = async () => {
        void sub.sync()
        await flush()
        raise()
    }
    const settleOldest = async (accepts: boolean) => {
        const [commit] = h.pendingCommits()
        if (!commit) return
        const next = accepts ? apply(server, commit) : undefined
        if (next) {
            server = next
            h.resolveNextCommit()
        } else {
            h.rejectNextCommit('permission-denied')
        }
        await flush()
        raise()
    }
    fire(server)

    // The user's own actions only. `touched` holds the paths they decided.
    let model: Docs = server
    const history: Docs[] = []
    const touched = new Set<string>()
    const theirs: Record<string, number> = {}
    const deletedByOthers = new Set<string>()
    const log: string[] = []

    const edit = (id: string, field: Field, value: number) => {
        const doc = model[id]
        if (doc) {
            touched.add(`${id}.${field}`)
            // The library records an undo step when the shown value changes.
            if (shown()[id]?.[field] !== value) history.push(model)
            model = { ...model, [id]: { ...doc, [field]: value } }
        }
        const handle = sub.getHandle() as { update: (diff: object) => void }
        const diff = { [field]: value }
        handle.update(kind === 'document' ? diff : { [id]: diff })
    }
    const remove = (id: string) => {
        if (model[id]) {
            history.push(model)
            model = { ...model }
            delete model[id]
            touched.add(id)
        }
        const handle = sub.getHandle()
        if ('remove' in handle) handle.remove(id)
        else handle.delete()
    }
    const undo = async () => {
        const before = model
        model = history.pop() ?? model
        for (const id of ids) {
            if (!before[id] !== !model[id]) {
                touched.add(id)
                deletedByOthers.delete(id)
            }
            for (const field of FIELDS) {
                if (before[id]?.[field] !== model[id]?.[field])
                    touched.add(`${id}.${field}`)
            }
        }
        await store.undoManager.undo()
    }

    for (let i = 0; i < 12; i++) {
        const action = random()
        const id = ids[Math.floor(random() * ids.length)]!
        const field = random() < 0.6 ? 'f' : 'g'
        const value = Math.floor(random() * 3)
        const isShown = shown()[id] !== undefined
        if (action < 0.3) {
            if (!isShown) continue
            log.push(`edit ${id}.${field}=${value}`)
            edit(id, field, value)
            if (options.saveEachEdit) await save()
        } else if (action < 0.45) {
            log.push('undo')
            await undo()
        } else if (action < 0.5 && options.deletes) {
            if (!isShown) continue
            log.push(`delete ${id}`)
            remove(id)
            await save()
        } else if (action < 0.65) {
            log.push('save')
            await save()
        } else if (action < 0.8) {
            const docs = snapshots.deliverNext()
            if (docs) log.push(`deliver ${serialize(docs)}`)
        } else if (action < 0.92) {
            const accepts = !options.rejects || random() < 0.6
            log.push(accepts ? 'accept' : 'reject')
            await settleOldest(accepts)
        } else if (options.remoteDeletes) {
            const isBusy = h
                .pendingCommits()
                .some((commit) =>
                    opsOf(commit).some(
                        (op) => op.type !== 'update' && idOf(op) === id
                    )
                )
            if (!server[id] || isBusy) continue
            log.push(`other client deletes ${id}`)
            server = { ...server }
            delete server[id]
            deletedByOthers.add(id)
            raise()
        } else if (options.remoteEdits && server[id]) {
            theirs[id] = 100 + i
            log.push(`other client sets ${id}.g=${theirs[id]}`)
            server = { ...server, [id]: { ...server[id], g: theirs[id] } }
            raise()
        }
    }

    // Accept and deliver all that is left, and save until nothing is sent.
    for (let round = 0; round < 12; round++) {
        runAllTasks()
        while (h.pendingCommits().length) {
            await settleOldest(true)
            runAllTasks()
        }
        if (sub.getState().isSynced) break
        await save()
    }
    runAllTasks()

    const problems: string[] = []
    for (const id of ids) {
        if (options.remoteDeletes) {
            if (deletedByOthers.has(id) && server[id])
                problems.push(`${id} was recreated`)
            continue
        }
        if (touched.has(id) && !model[id] !== !server[id]) {
            problems.push(`${id} ${server[id] ? 'came back' : 'is gone'}`)
        }
        if (!model[id] || !server[id]) continue
        for (const field of FIELDS) {
            const path = `${id}.${field}`
            const isContested = options.remoteEdits && field === 'g'
            if (
                touched.has(path) &&
                !isContested &&
                server[id]![field] !== model[id]![field]
            )
                problems.push(`${path} lost the user's value`)
        }
        if (
            theirs[id] !== undefined &&
            !touched.has(id) &&
            !touched.has(`${id}.g`) &&
            server[id]!.g !== theirs[id]
        )
            problems.push(`${id}.g lost the other client's value`)
    }
    if (serialize(shown()) !== serialize(server))
        problems.push('the view differs from the server')
    if (!sub.getState().isSynced) problems.push('it never settles')
    sub.stop()
    return problems.length ? { seed, problems, log } : undefined
}

beforeEach(() => {
    installTaskQueue()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(console, 'warn').mockImplementation(() => {})
})

afterEach(() => {
    vi.restoreAllMocks()
    uninstallTaskQueue()
})

const groups: Record<string, Options> = {
    'edits and undos': {},
    'edits saved at once': { saveEachEdit: true },
    rejections: { saveEachEdit: true, rejects: true },
    "other clients' edits": { saveEachEdit: true, remoteEdits: true },
    deletes: { saveEachEdit: true, deletes: true },
    'deletes, rejections, and other clients': {
        saveEachEdit: true,
        deletes: true,
        rejects: true,
        remoteEdits: true,
    },
    "other clients' deletes": {
        saveEachEdit: true,
        deletes: true,
        rejects: true,
        remoteDeletes: true,
    },
}

describe.each(['document', 'collection'] as const)('%s', (kind) => {
    it.each(Object.entries(groups))(
        'random %s end on what the user asked for',
        async (_, options) => {
            const failures = []
            for (let seed = FROM + 1; seed <= FROM + COUNT; seed++) {
                const failure = await run(kind, seed, options)
                if (failure) failures.push(failure)
            }
            expect(failures).toEqual([])
        },
        600_000
    )
})
