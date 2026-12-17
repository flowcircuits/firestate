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

import { increment } from 'firebase/firestore'
import { createHarness } from './test-harness'
import {
    createFirestoreModel,
    installAppTimers,
    runAppTimers,
    uninstallAppTimers,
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
    /** Some edits of `g` are `increment(1)`. */
    increments?: boolean
    /**
     * Let the SDK run operations, deliver events, and run the app's timers at
     * random moments, instead of running each operation at once.
     */
    drifts?: boolean
}

const run = async (
    kind: 'document' | 'collection',
    seed: number,
    options: Options,
    /** Save once more and return what is stored, with or without stop(). */
    ending?: 'stay' | 'stop'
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
    const initial: Docs = Object.fromEntries(
        ids.map((id) => [id, { f: 0, g: 0 }])
    )
    const seenMissing = new Set<string>()
    const fire = (docs: Docs) => {
        for (const id of ids) if (!docs[id]) seenMissing.add(id)
        if (kind === 'document') h.fireDocSnapshot(docs.X ?? null)
        else h.fireCollectionSnapshot(docs)
    }
    const model = createFirestoreModel(h, initial as never, fire as never)
    const server = () => model.server() as Docs
    const shown = (): Docs => {
        const { data } = sub.getState()
        if (kind === 'collection') return data as Docs
        return data ? { X: data as Data } : {}
    }
    const run = async () => {
        await model.flush()
        if (!options.drifts) await model.runOperations()
    }
    const save = async () => {
        void sub.sync()
        await run()
    }
    fire(initial)

    // The user's own actions only. `touched` holds the paths they decided.
    let intended: Docs = initial
    const history: Docs[] = []
    const touched = new Set<string>()
    const theirs: Record<string, number> = {}
    const deletedByOthers = new Set<string>()
    const log: string[] = []

    const edit = (id: string, field: Field, value: number) => {
        const doc = intended[id]
        if (doc) {
            touched.add(`${id}.${field}`)
            // The library records an undo step when the shown value changes.
            if (shown()[id]?.[field] !== value) history.push(intended)
            intended = { ...intended, [id]: { ...doc, [field]: value } }
        }
        const handle = sub.getHandle() as { update: (diff: object) => void }
        const diff = { [field]: value }
        handle.update(kind === 'document' ? diff : { [id]: diff })
    }
    const remove = (id: string) => {
        if (intended[id]) {
            history.push(intended)
            intended = { ...intended }
            delete intended[id]
            touched.add(id)
        }
        if (deletedByOthers.has(id)) deletedByOthersFirst.add(id)
        const handle = sub.getHandle()
        if ('remove' in handle) handle.remove(id)
        else handle.delete()
    }
    // An undo of our delete brings a document back, unless another client had
    // deleted it first and that snapshot is still to come. Then it stays gone.
    const deletedByOthersFirst = new Set<string>()
    const undo = async () => {
        const before = intended
        intended = history.pop() ?? intended
        for (const id of ids) {
            if (!before[id] !== !intended[id]) {
                touched.add(id)
                if (!deletedByOthersFirst.has(id) || seenMissing.has(id))
                    deletedByOthers.delete(id)
            }
            for (const field of FIELDS) {
                if (before[id]?.[field] === intended[id]?.[field]) continue
                const path = `${id}.${field}`
                if (intended[id]?.[field] === undefined) touched.delete(path)
                else touched.add(path)
            }
        }
        await store.undoManager.undo()
    }

    for (let i = 0; i < 12; i++) {
        if (options.drifts) {
            for (let steps = Math.floor(random() * 4); steps > 0; steps--) {
                const step = random()
                if (step < 0.45) await model.runOperation()
                else if (step < 0.9) model.deliver()
                else runAppTimers()
                log.push(step < 0.45 ? 'run' : step < 0.9 ? 'event' : 'timers')
            }
        }
        const action = random()
        const id = ids[Math.floor(random() * ids.length)]!
        const field = random() < 0.6 ? 'f' : 'g'
        const value = Math.floor(random() * 3)
        const isShown = shown()[id] !== undefined
        if (
            action < 0.3 &&
            options.increments &&
            field === 'g' &&
            value === 2
        ) {
            // The result is the server's to decide, until the user sets `g`.
            log.push(`increment ${id}.g`)
            touched.delete(`${id}.g`)
            const forget = (docs: Docs): Docs =>
                docs[id]
                    ? { ...docs, [id]: { ...docs[id], g: undefined } }
                    : docs
            intended = forget(intended)
            // It is not in the undo history, so an undo does not change it.
            history.splice(0, history.length, ...history.map(forget))
            const handle = sub.getHandle() as {
                update: (diff: object, options: object) => void
            }
            const diff = { g: increment(1) }
            handle.update(kind === 'document' ? diff : { [id]: diff }, {
                undoable: false,
            })
            await save()
        } else if (action < 0.3) {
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
            const docs = model.deliverSnapshot() as Docs | undefined
            if (docs) log.push(`deliver ${serialize(docs)}`)
        } else if (action < 0.92) {
            const accepts = !options.rejects || random() < 0.6
            log.push(accepts ? 'accept' : 'reject')
            if (accepts) model.accept()
            else model.reject()
            await run()
        } else if (options.remoteDeletes) {
            if (!server()[id] || model.isReplacing(id)) continue
            log.push(`other client deletes ${id}`)
            model.remote((docs) => {
                const { [id]: _, ...rest } = docs
                return rest
            })
            deletedByOthers.add(id)
            seenMissing.delete(id)
            await run()
        } else if (options.remoteEdits && server()[id]) {
            theirs[id] = 100 + i
            log.push(`other client sets ${id}.g=${theirs[id]}`)
            model.remote((docs) => ({
                ...docs,
                [id]: { ...docs[id], g: theirs[id] },
            }))
            await run()
        }
    }

    if (ending) {
        const leave = () => ending === 'stop' && sub.stop()
        if (random() < 0.5) {
            await save()
            leave()
        } else {
            leave()
            await undo()
            await save()
        }
        await model.settle()
        if (ending === 'stay') sub.stop()
        return { stored: serialize(server()), log, left: h.isListening() }
    }

    // Accept and deliver all that is left, and save until nothing is sent.
    for (let round = 0; round < 12; round++) {
        await model.settle()
        if (sub.getState().isSynced) break
        await save()
    }
    await model.settle()

    const stored = server()
    const problems: string[] = []
    for (const id of ids) {
        if (options.remoteDeletes) {
            if (deletedByOthers.has(id) && stored[id])
                problems.push(`${id} was recreated`)
            continue
        }
        if (touched.has(id) && !intended[id] !== !stored[id]) {
            problems.push(`${id} ${stored[id] ? 'came back' : 'is gone'}`)
        }
        if (!intended[id] || !stored[id]) continue
        for (const field of FIELDS) {
            const path = `${id}.${field}`
            const isContested = options.remoteEdits && field === 'g'
            if (
                touched.has(path) &&
                !isContested &&
                stored[id]![field] !== intended[id]![field]
            )
                problems.push(`${path} lost the user's value`)
        }
        if (
            theirs[id] !== undefined &&
            !touched.has(id) &&
            !touched.has(`${id}.g`) &&
            stored[id]!.g !== theirs[id]
        )
            problems.push(`${id}.g lost the other client's value`)
    }
    if (serialize(shown()) !== serialize(stored))
        problems.push('the view differs from the server')
    if (!sub.getState().isSynced) problems.push('it never settles')
    sub.stop()
    return problems.length ? { seed, problems, log } : undefined
}

beforeEach(() => {
    installAppTimers()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(console, 'warn').mockImplementation(() => {})
})

afterEach(() => {
    vi.restoreAllMocks()
    uninstallAppTimers()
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
    'increments and edits': { saveEachEdit: true, increments: true },
    'drifting edits and undos': { saveEachEdit: true, drifts: true },
    'drifting increments and edits': {
        saveEachEdit: true,
        increments: true,
        drifts: true,
    },
    'drifting deletes, rejections, and other clients': {
        saveEachEdit: true,
        deletes: true,
        rejects: true,
        remoteEdits: true,
        drifts: true,
    },
    "drifting other clients' deletes": {
        saveEachEdit: true,
        deletes: true,
        rejects: true,
        remoteDeletes: true,
        drifts: true,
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

    it.each(Object.entries(groups))(
        'random %s store the same when the last subscriber leaves',
        async (_, options) => {
            const failures = []
            for (let seed = FROM + 1; seed <= FROM + COUNT; seed++) {
                const stay = await run(kind, seed, options, 'stay')
                const stop = await run(kind, seed, options, 'stop')
                if (JSON.stringify(stay) !== JSON.stringify(stop))
                    failures.push({ seed, stay, stop })
            }
            expect(failures).toEqual([])
        },
        600_000
    )
})
