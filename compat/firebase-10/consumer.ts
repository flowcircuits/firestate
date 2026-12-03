/**
 * A consumer of the packed @hvakr/firestate, type-checked against
 * firebase@10.0.0, the floor of the declared peer range, with
 * `skipLibCheck: false`, so the published declarations themselves are
 * checked. Run it with `pnpm check:firebase-10`.
 */
import {
    deleteField,
    serverTimestamp,
    Timestamp,
    type DocumentReference,
} from 'firebase/firestore'
import { z } from 'zod'
import {
    col,
    createFirestate,
    doc,
    type CollectionHandle,
    type DocumentFieldPath,
    type DocumentHandle,
} from '@hvakr/firestate'

const Load = z.discriminatedUnion('method', [
    z.object({ method: z.literal('DENSITY'), density: z.number() }),
    z.object({ method: z.literal('POWER'), power: z.number() }),
])

const Project = z.object({
    name: z.string(),
    load: Load.optional(),
    at: z.instanceof(Timestamp).optional(),
    extra: z.unknown().optional(),
})

const Space = z.object({
    name: z.string(),
    owner: z.custom<DocumentReference>().optional(),
    requirements: z
        .record(
            z.enum(['COOLING', 'HEATING']),
            z.object({ load: Load.optional() })
        )
        .optional(),
})

const { useProject, useSpaces } = createFirestate({
    project: doc({ path: 'projects/{projectId}', schema: Project }),
    spaces: col({ path: 'projects/{projectId}/spaces', schema: Space }),
})

type ProjectData = z.infer<typeof Project>
type SpaceData = z.infer<typeof Space>

export const useConsumer = (
    next: z.infer<typeof Load>,
    owner: DocumentReference
) => {
    const project = useProject({ projectId: 'p' })
    const spaces = useSpaces({ projectId: 'p' })

    project.replaceAt(['load'], { method: 'POWER', power: 300 })
    project.replaceAt(['load'], next, { undoGroupId: 'g' })
    project.replaceAt(['at'], Timestamp.now())
    project.replaceAt(['extra'], { at: serverTimestamp() })
    spaces.replaceAt(['s1', 'owner'], owner)
    spaces.replaceAt(['s1', 'requirements', 'COOLING', 'load'], {
        method: 'DENSITY',
        density: 2,
    })
    project.update({ name: 'Office' })

    // @ts-expect-error `power` must be a number
    project.replaceAt(['load'], { method: 'POWER', power: 'high' })
    // @ts-expect-error not a field
    project.replaceAt(['lod'], next)
    // @ts-expect-error a bare sentinel is not a complete value
    project.replaceAt(['extra'], deleteField())
    // @ts-expect-error undefined is not a complete value
    project.replaceAt(['extra'], undefined)

    const handle: DocumentHandle<ProjectData> = project as never
    const collection: CollectionHandle<SpaceData> = spaces as never
    const path: DocumentFieldPath<ProjectData> = ['load', 'method']
    return { handle, collection, path }
}
