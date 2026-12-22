import type { ImageRequestedSpec, MediaParameterSources } from './media-spec-contract'
import type { MediaUpstreamError } from './media-upstream-error'
import type { MediaFailure } from './media-failure'
import type { SepRuntimeV3ProfileMetadata } from './sep-runtime-v3-contract'
import type { MediaExecutionFields } from './media-execution'
export type ImageMime = 'image/png' | 'image/jpeg' | 'image/webp'
export type MediaOperation = 'generate' | 'edit'
export type MediaToolName = 'media_get_capabilities' | 'media_generate_image' | 'media_get_job' | 'media_cancel_job'
export type MediaGenerationStatus = 'SUBMITTING' | 'QUEUED' | 'RUNNING' | 'SUBMISSION_UNKNOWN' | 'SUCCEEDED' | 'PARTIAL_SUCCEEDED' | 'FAILED' | 'CANCELLED' | 'RESULT_EXPIRED'
export type MediaTrackingStatus = 'ACTIVE' | 'INTERRUPTED' | 'AUTH_REQUIRED' | 'STOPPED'
export type MediaSaveStatus = 'PENDING' | 'SAVING' | 'SAVED' | 'SAVE_FAILED' | 'MISSING'

export interface MediaProfile extends Partial<SepRuntimeV3ProfileMetadata> {
  profileId: string
  kind: 'image'
  displayName: string
  configVersion: string
  operations: MediaOperation[]
  executionMode: 'async-query' | 'sync-response'
  capabilities: { referenceImage: boolean; cancel: boolean; recoverByRequestId: boolean }
  allowedAspectRatios: string[]
  allowedSizes?: string[]
  allowedQualities?: string[]
  defaultSize?: string
  defaultQuality?: string
  maxCount?: number
  maxCountSource?: 'local-output-safety'
  adapter?: { id: string; version: string; available: boolean; reason?: string; operations: string[]; referenceSupport: { maxCount: number; maxInputBytes: number; mimeTypes: string[] }; supportsTaskQuery: boolean; supportsCancel: boolean }
  authorized?: boolean
  unavailableReason?: string
  capabilityHints?: Array<{ field: string; values: Array<string | number | boolean>; source: string; observedAt: string | null; confidence: 'verified' | 'declared' | 'unknown' }>
}

export interface MediaCapabilities {
  protocolVersion: 1 | 3
  defaultProfileId?: string | null
  tools: MediaToolName[]
  profiles: MediaProfile[]
}

export interface MediaGenerationInput {
  profileId: string
  operation: MediaOperation
  localAssetIds: string[]
  creativeBrief: string
  parameters: ImageRequestedSpec
  protocolVersion?: 3
  requestedSpec?: ImageRequestedSpec
  parameterSources?: MediaParameterSources
  specRevision?: number
}

export interface MediaAssetView {
  localAssetId: string
  taskId: string
  jobId: string | null
  outputId: string | null
  source: 'reference' | 'output'
  mime: ImageMime
  size: number
  width: number
  height: number
  status: MediaSaveStatus
}

export interface MediaJobView extends MediaExecutionFields {
  rateLimitRetryAt?: number
  platformStatus?: MediaGenerationStatus
  jobId: string
  taskId: string
  runId: string
  profileId: string
  operation: MediaOperation
  parameters: MediaGenerationInput['parameters']
  protocolVersion?: 3
  parameterSources?: MediaParameterSources
  specRevision?: number
  requestedSpec?: ImageRequestedSpec
  effectiveSpec?: ImageRequestedSpec
  actualSpec?: ImageRequestedSpec
  generationStatus: MediaGenerationStatus
  trackingStatus: MediaTrackingStatus
  saveStatus: MediaSaveStatus
  billingStatus: string
  lastQueriedAt?: number
  providerWaitMs?: number
  downloadMs?: number
  error: string | null
  upstreamError?: MediaUpstreamError
  failure?: MediaFailure
  submissionFailure?: MediaFailure
  outputErrors?: { index: number; code: string }[]
  /** Original receipt order, including outputs still waiting to be saved. */
  outputIds?: string[]
  createdAt: number
  updatedAt: number
  assets: MediaAssetView[]
  canCancelUpstream: boolean
  canRetrySave?: boolean
  canResumeTracking?: boolean
}

export interface MediaTaskView {
  capabilities: MediaCapabilities | null
  unavailableReason: string | null
  assets: MediaAssetView[]
  selectedReferenceIds: string[]
  jobs: MediaJobView[]
  archived: boolean
}

export interface MediaPreview {
  mime: ImageMime
  bytes: Uint8Array
}
