import { z } from 'zod'
import { imageRequestedSpecSchema, mediaParameterSourcesSchema } from './media-spec-contract'
import { MAX_MEDIA_REFERENCES } from './media-references'

/** Model-facing identities only; never include local paths or platform upload IDs. */
const referenceId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/)
export const IMAGE_INPUT_BRIEF_LIMIT = 20_000
export const imageInputBriefSchema = z.string().trim().min(1).max(IMAGE_INPUT_BRIEF_LIMIT)
export const imageInputReferencesSchema = z.array(referenceId).max(MAX_MEDIA_REFERENCES)
  .refine(ids => new Set(ids).size === ids.length, { params: { reason: 'reference-selection-duplicate' } })
export const mediaReplacementInputSchema = z.object({
  jobIds: z.array(referenceId).min(1).max(16),
}).strict().refine(({ jobIds }) => new Set(jobIds).size === jobIds.length)

export const mediaUnconfirmedJobsSchema = z.array(z.object({
  jobId: referenceId, creativeBrief: z.string().max(300), replacementAvailable: z.boolean(),
})).max(32)

export const mediaReferenceSourceSchema = z.discriminatedUnion('source', [
  z.object({ localAssetId: referenceId, source: z.literal('attachment'), attachmentId: referenceId, displayName: z.string().min(1).max(256) }),
  z.object({ localAssetId: referenceId, source: z.literal('generated'), sourceArtifactId: referenceId,
    jobId: referenceId.optional(), outputId: z.string().min(1).max(1024).optional() }),
])
export type MediaReferenceSource = z.infer<typeof mediaReferenceSourceSchema>

/** The model supplies specification decisions; the host validates authorization without inventing defaults. */
export const mediaToolGenerationInputSchema = z.object({
  requirementId: z.string().trim().min(1).max(128).optional(),
  creativeBrief: imageInputBriefSchema,
  localAssetIds: imageInputReferencesSchema.optional(),
  parameters: z.object({
    aspectRatio: z.string().min(1).max(32).optional(), count: z.number().int().min(1).max(16).optional(),
    size: z.string().min(1).max(64).optional(), quality: z.string().min(1).max(64).optional(),
  }).strict().optional(),
  protocolVersion: z.literal(3).optional(),
  requestedSpec: imageRequestedSpecSchema.optional(),
  parameterSources: mediaParameterSourcesSchema.optional(),
  specRevision: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
  // Retain persisted tool calls while allowing new calls to omit host-owned configuration.
  profileId: z.string().min(1).max(256).optional(),
  operation: z.enum(['generate', 'edit']).optional(),
}).strict()
