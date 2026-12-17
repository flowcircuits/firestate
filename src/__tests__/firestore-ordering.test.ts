import { afterEach, describe, expect, it } from 'vitest'
import { deleteApp, initializeApp, type FirebaseApp } from 'firebase/app'
import {
    collection,
    deleteDoc,
    disableNetwork,
    doc,
    getFirestore,
    onSnapshot,
    onSnapshotsInSync,
    setDoc,
    terminate,
    type Firestore,
} from 'firebase/firestore'

// `fence` in src/core/outstanding-write.ts relies on the order in which the
// Firestore SDK delivers events. These tests run the real SDK without a network,
// so an SDK update that changes the order fails here.

let app: FirebaseApp | undefined

const open = async (): Promise<Firestore> => {
    app = initializeApp({ projectId: 'demo-ordering' }, `app-${Math.random()}`)
    const firestore = getFirestore(app)
    await disableNetwork(firestore)
    return firestore
}

afterEach(async () => {
    if (app) await deleteApp(app)
    app = undefined
})

const fence = (firestore: Firestore, callback: () => void) => {
    const unsubscribe = onSnapshotsInSync(firestore, () => {
        unsubscribe()
        callback()
    })
}

describe('the order of Firestore events', () => {
    it('delivers the snapshot of a write between the fences around it', async () => {
        const firestore = await open()
        const docs = collection(firestore, 'docs')
        const events: string[] = []
        let unsubscribe = () => {}
        await new Promise<void>((resolve) => {
            unsubscribe = onSnapshot(docs, (snapshot) => {
                const ids = snapshot.docs.map(
                    (document) => `${document.id}${document.data().f}`
                )
                events.push(`[${ids.join()}]`)
                resolve()
            })
        })
        events.length = 0

        const write = (name: string, send: () => Promise<void>) => {
            fence(firestore, () => events.push(`before ${name}`))
            void send().catch(() => {})
            fence(firestore, () => events.push(`after ${name}`))
        }
        // One task submits all of them, so no snapshot comes in between.
        write('set X1', () => setDoc(doc(docs, 'X'), { f: 1 }))
        write('set X1 again', () => setDoc(doc(docs, 'X'), { f: 1 }))
        write('delete X', () => deleteDoc(doc(docs, 'X')))
        write('delete X again', () => deleteDoc(doc(docs, 'X')))
        await new Promise<void>((resolve) => fence(firestore, resolve))
        unsubscribe()

        expect(events).toEqual([
            'before set X1',
            '[X1]',
            'after set X1',
            'before set X1 again',
            'after set X1 again',
            'before delete X',
            '[]',
            'after delete X',
            'before delete X again',
            'after delete X again',
        ])
    })

    it('throws for a fence after Firestore was terminated', async () => {
        const firestore = await open()
        await terminate(firestore)
        expect(() => fence(firestore, () => {})).toThrow()
    })
})
