import { z } from 'zod'
import { checkRateLimitAuth, responseRetryDelay, retryRateLimited } from '../rate-limit-retry'
import { readApiDiagnostic, transportApiDiagnostic } from './api-diagnostic'
import { UploadLimitError } from '../../errors/upload-limit-error'
import type { ApiDiagnostic } from '../../../src/shared/api-diagnostic'
import { LoginFeedbackError, isTransportTimeout } from './login-error'
import {
  notificationPageSchema, notificationQuerySchema, notificationCategoryQuerySchema,
  notificationIdSchema, unreadNotificationCountSchema,
  type NotificationPage, type NotificationQuery, type NotificationCategoryQuery,
} from '../../../src/shared/notification-contracts'
export type { PlatformNotification as Notification, NotificationQuery } from '../../../src/shared/notification-contracts'
import { config } from '../config'
import { logger } from '../logger'
import {
  accountMessageSchema, accountPasswordResultSchema, accountProfileSchema,
  type AccountEmailChangeInput, type AccountMessage, type AccountNameInput,
  type AccountPasswordInput, type AccountPasswordResult, type AccountProfile,
} from '../../../src/shared/account-settings-contracts'

import { platformSourceHeaders } from './platform-source-headers'
import { parseEmployeeRuntimeManifest, type EmployeeRuntimeManifest } from './employee-runtime-contract'
import { sepMediaRuntimeSchema } from './sep-media-runtime-contract'
import {
  enterpriseOrganizationSchema, enterpriseOverviewSchema, platformEmployeePageSchema, employeeAccessRequestSchema, employeeAccessRequestInputSchema, skillVersionSchema,
  personalSkillVersionRequestSchema, personalSkillSubmissionResponseSchema, idempotencyKeySchema, skillVersionQuerySchema,
  skillVersionReviewQuerySchema, skillVersionReviewRequestSchema, skillVersionIdSchema,
  skillVersionListSchema, skillVersionReviewPageSchema,
} from '../../../src/shared/platform-supplement-contracts'
import {
  computeAllowanceSchema, personalWalletSchema, walletTransactionsPageSchema,
  computeUsageRecordsPageSchema, computeUsageBreakdownSchema,
  computePageQuerySchema, computeUsageQuerySchema, computeBreakdownDaysSchema,
} from '../../../src/shared/compute-credit-contracts'
import {
  PROFILE_IMAGE_MAX_BYTES, PROFILE_IMAGE_SIZE_MESSAGE,
  clientProfileSchema, enterpriseLogoUploadResponseSchema, personalRechargeOrderSchema,
  personalRechargeQuerySchema, personalRechargeReconcileSchema, personalRechargeRequestSchema,
  personalRechargeStatusResponseSchema,
  userAvatarUploadResponseSchema,
} from '../../../src/shared/profile-wallet-contracts'
import type {
  ComputeAllowance, PersonalWallet, WalletTransactionsPage, ComputeUsageRecordsPage,
  ComputeUsageBreakdown, ComputePageQuery, ComputeUsageQuery,
} from '../../../src/shared/compute-credit-contracts'
import type {
  EnterpriseOrganization, EnterpriseOverview, PlatformEmployeePage, EmployeeAccessRequest, EmployeeAccessRequestInput, SkillVersion, PersonalSkillVersionRequest,
  SkillVersionQuery, SkillVersionReviewQuery, SkillVersionReviewRequest, SkillVersionReviewPage,
} from '../../../src/shared/platform-supplement-contracts'
import type {
  ClientProfile, EnterpriseLogoUploadResponse, PersonalRechargeOrder, PersonalRechargeReconcileResult,
  PersonalRechargeRequest, PersonalRechargeStatusResponse, UserAvatarUploadResponse,
} from '../../../src/shared/profile-wallet-contracts'
export type {
  EnterpriseOrganization, EnterpriseOverview, PlatformEmployeePage, EmployeeAccessRequest, EmployeeAccessRequestInput, SkillVersion, PersonalSkillVersionRequest,
  SkillVersionQuery, SkillVersionReviewQuery, SkillVersionReviewRequest, SkillVersionReviewPage,
} from '../../../src/shared/platform-supplement-contracts'
export type {
  ClientProfile, EnterpriseLogoUploadResponse, PersonalRechargeOrder, PersonalRechargeReconcileResult,
  PersonalRechargeRequest, PersonalRechargeStatusResponse, UserAvatarUploadResponse,
} from '../../../src/shared/profile-wallet-contracts'
import type { Subscription } from '../../../src/shared/types'
import { modelCatalogSchema, type ModelCatalogEntry } from '../../../src/shared/model-catalog-contracts'

export type { Subscription } from '../../../src/shared/types'

export type SubscriptionStatus = 'ACTIVE' | 'PAUSED' | 'REVOKED'

const log = logger.child('platform-api')

export class SkillSubmissionResponseError extends Error {
  constructor() {
    super('Personal skill submission response could not be validated')
    this.name = 'SkillSubmissionResponseError'
  }
}

export interface PlatformUser {
  id: string
  email: string
  name: string
  role: string
}

export interface PlatformEnterprise {
  id: string
  name: string
}

export interface PlatformDevice {
  id: string
  fingerprint: string
  platform: string
  lastSeenAt: string
}

export interface LoginRequest {
  email: string
  password: string
  fingerprint: string
  platform: string
  clientVersion?: string
}

export interface LoginResponse {
  accessToken: string
  refreshToken: string
  accessTokenExpiresIn: number
  refreshTokenExpiresIn: number
  user: PlatformUser
  enterprise: PlatformEnterprise | null
  devices: PlatformDevice[]
}

export interface RefreshResponse {
  accessToken: string
  refreshToken: string
  accessTokenExpiresIn: number
  user: PlatformUser
  enterprise: PlatformEnterprise | null
}

export interface EmploymentTokenRequest {
  refreshToken: string
  subscriptionId: string
}

export interface EmploymentTokenResponse {
  employmentToken: string
  refreshToken: string
  expiresIn: number
  employment: {
    id: string
    name: string
    templateId: string
    status: SubscriptionStatus
  }
}

export interface EmployeeSkill {
  capability: {
    id: string
    name: string
    description: string
    type: string
  }
  currentVersion: {
    id: string
    capabilityId: string
    scope: string
    enterpriseId: string | null
    version: string
    changeSummary: string
    status: string
    createdAt: string
    updatedAt: string
  }
  latestPublishedVersion?: SkillVersion | null
  versions: SkillVersion[]
  upgradeAvailable: boolean
}

export interface EmployeeSkillsResponse {
  subscriptionId: string
  canManage: boolean
  skills: EmployeeSkill[]
}

export interface SkillPreviewResponse {
  content: string
  [key: string]: unknown
}

export interface EmployeeStatus {
  employeeId: string
  status: string
}

export interface UploadFile {
  key: string
  url?: string
  [key: string]: unknown
}

export interface UploadInput {
  bytes: Uint8Array
  filename: string
  contentType: string
}

export interface ApiError {
  statusCode: number
  message: string
  retryAfterMs?: number
  requestId?: string
  timestamp?: string
  path?: string
  diagnostic?: ApiDiagnostic
}

type AuthApiResource =
  | 'subscriptions'
  | 'employment-token'
  | 'skills'
  | 'knowledge'
  | 'refresh'
  | 'login'
  | 'notifications'
  | 'upload'
  | 'organization'
  | 'overview'
  | 'compute-credit'
  | 'personal-wallet'
  | 'profile'
  | 'employee-directory'
  | 'employee-access-requests'
  | 'model-catalog'
  | 'model-config'

export class AuthApiError extends Error {
  constructor(
    public readonly error: ApiError,
    public readonly resource?: AuthApiResource,
    options?: ErrorOptions,
  ) {
    super(error.message, options)
    this.name = 'AuthApiError'
  }

  get statusCode(): number {
    return this.error.statusCode
  }

  get isUnauthorized(): boolean {
    return this.error.statusCode === 401 && this.error.diagnostic?.source !== 'upstream'
  }

  get isForbidden(): boolean {
    return this.error.statusCode === 403 && this.error.diagnostic?.source !== 'upstream'
  }

  get isNetworkError(): boolean {
    return this.error.statusCode === 0 || this.error.statusCode >= 500
  }
}

async function parseError(response: Response, resource: AuthApiResource, secrets: readonly string[], signal?: AbortSignal): Promise<AuthApiError> {
  const diagnostic = await readApiDiagnostic(response, resource, { secrets, signal })
  const retryAfterMs = responseRetryDelay(response, diagnostic)
  const body = diagnostic.body && typeof diagnostic.body === 'object' && !Array.isArray(diagnostic.body) ? diagnostic.body : {}
  const error = new AuthApiError({
    statusCode: response.status,
    message: resource === 'login' && typeof body.message === 'string' ? body.message : diagnostic.message ?? '未返回可读原因',
    requestId: diagnostic.sepRequestId, diagnostic,
    ...(typeof body.timestamp === 'string' ? { timestamp: body.timestamp } : {}),
    ...(typeof body.path === 'string' ? { path: body.path } : {}),
    ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
  }, resource)
  if (response.status === 429) checkRateLimitAuth(diagnostic, error)
  return error
}

// Notifications own their cooldown in the renderer. Only replay reads and keyed writes here.
function platformFetch(input: string, init: RequestInit, resource: AuthApiResource, secret: string): Promise<Response> {
  const read = !init.method || init.method === 'GET'
  if (resource === 'notifications' || (!read && !new Headers(init.headers).has('Idempotency-Key'))) return fetch(input, init)
  return retryRateLimited(async signal => {
    const requestSignal = read ? AbortSignal.any([signal, AbortSignal.timeout(15_000)]) : signal
    const response = await fetch(input, { ...init, signal: requestSignal })
    if (response.status === 429) throw await parseError(response, resource, [secret], requestSignal)
    return response
  }, { signal: init.signal ?? undefined, maxRetryWaitMs: 15_000 })
}

async function getJson<T>(path: string, accessToken: string, resource: AuthApiResource, signal?: AbortSignal): Promise<T> {
  const boundedRead = ['notifications', 'skills', 'subscriptions', 'model-catalog', 'model-config'].includes(resource)
  const requestSignal = resource === 'notifications' ? signal ?? AbortSignal.timeout(15_000) : signal
  const failTransport = (error: unknown): never => {
    if (boundedRead && !signal?.aborted && (error instanceof TypeError || isTransportTimeout(error))) {
      const diagnostic = transportApiDiagnostic(error, resource, [accessToken])
      throw new AuthApiError({ statusCode: 0, message: 'Platform read connection failed or timed out', diagnostic }, resource, { cause: diagnostic.transportError })
    }
    throw error
  }
  const response = await platformFetch(`${config.SEP_BASE_URL}${path}`, {
    headers: {
      Authorization: `Bearer ${accessToken}`,
      ...(resource === 'notifications' ? { Origin: config.SEP_WEB_ORIGIN } : {}),
    },
    signal: requestSignal,
  }, resource, accessToken).catch(failTransport)
  if (resource === 'skills' && path.startsWith('/enterprise/skill-versions?')) {
    const fields = { method: 'GET', path: '/enterprise/skill-versions', statusCode: response.status, ok: response.ok }
    if (response.ok) log.trace('skill version query response received', fields)
    else log.warn('skill version query response received', fields)
  }
  if (!response.ok) throw await parseError(response, resource, [accessToken], requestSignal)
  return response.json().catch(failTransport) as Promise<T>
}

async function postJson<T>(
  path: string, body: unknown, accessToken: string, resource: AuthApiResource,
  idempotencyKey?: string,
): Promise<T> {
  const response = await platformFetch(`${config.SEP_BASE_URL}${path}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Origin: config.SEP_WEB_ORIGIN,
      ...(path === '/enterprise/skill-versions' ? platformSourceHeaders(config.SEP_WEB_ORIGIN) : {}),
      'Content-Type': 'application/json',
      ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
    },
    body: JSON.stringify(body),
  }, resource, accessToken)
  if (path === '/enterprise/skill-versions') {
    const fields = { method: 'POST', path, statusCode: response.status, ok: response.ok, idempotencyKey }
    if (response.ok) log.info('personal skill upload response received', fields)
    else log.warn('personal skill upload response received', fields)
  }
  if (!response.ok) throw await parseError(response, resource, [accessToken])
  try {
    return await response.json() as T
  } catch (error) {
    if (path !== '/enterprise/skill-versions') throw error
    log.error('personal skill upload result invalid', { idempotencyKey, phase: 'response-json', statusCode: response.status })
    throw new SkillSubmissionResponseError()
  }
}

async function postMultipart<T>(
  path: string, input: UploadInput, accessToken: string, resource: AuthApiResource,
): Promise<T> {
  const form = new FormData()
  form.append('file', new Blob([input.bytes], { type: input.contentType }), input.filename)
  const response = await fetch(`${config.SEP_BASE_URL}${path}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      ...platformSourceHeaders(config.SEP_WEB_ORIGIN),
    },
    body: form,
  })
  if (!response.ok) {
    const failure = await parseError(response, resource, [accessToken])
    const uploadLimit = path === '/users/me/avatar' || path === '/enterprise/logo'
      ? UploadLimitError.fromDiagnostic(failure.error.diagnostic, 'profile-upload') : undefined
    throw uploadLimit ?? failure
  }
  return response.json() as Promise<T>
}

function validateImageInput(input: UploadInput): UploadInput {
  const allowedTypes = new Set(['image/png', 'image/jpeg', 'image/webp'])
  const extensions: Record<string, string[]> = {
    'image/png': ['.png'],
    'image/jpeg': ['.jpg', '.jpeg'],
    'image/webp': ['.webp'],
  }
  if (!(input.bytes instanceof Uint8Array) || input.bytes.byteLength === 0 || input.bytes.byteLength > PROFILE_IMAGE_MAX_BYTES) {
    throw new Error(PROFILE_IMAGE_SIZE_MESSAGE)
  }
  if (!allowedTypes.has(input.contentType)) throw new Error('仅支持 PNG、JPEG 或 WebP 图片')
  if (input.filename !== input.filename.split(/[\\/]/).pop()) throw new Error('图片文件名无效')
  const extension = input.filename.slice(input.filename.lastIndexOf('.')).toLowerCase()
  if (!extensions[input.contentType]?.includes(extension)) throw new Error('图片扩展名与 MIME 类型不匹配')
  return input
}

const loginResponseSchema = z.object({
  accessToken: z.string().min(1),
  refreshToken: z.string().min(1),
  accessTokenExpiresIn: z.number().finite().positive().optional(),
  expiresIn: z.number().finite().positive().optional(),
  refreshTokenExpiresIn: z.number().finite().positive(),
  user: z.object({ id: z.string().min(1), email: z.string().email(), name: z.string(), role: z.string() }),
  enterprise: z.object({ id: z.string().min(1), name: z.string() }).nullable(),
  devices: z.array(z.object({ id: z.string(), fingerprint: z.string(), platform: z.string(), lastSeenAt: z.string() })),
}).refine(value => value.accessTokenExpiresIn !== undefined || value.expiresIn !== undefined)
  .transform(({ expiresIn, ...value }) => ({ ...value, accessTokenExpiresIn: value.accessTokenExpiresIn ?? expiresIn ?? 3600 }))

export async function login(request: LoginRequest): Promise<LoginResponse> {
  let response: Response
  try {
    response = await fetch(`${config.SEP_BASE_URL}/client/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(request),
    })
  } catch (error) {
    throw new LoginFeedbackError(isTransportTimeout(error) ? 'timeout' : 'network', error)
  }
  if (!response.ok) throw await parseError(response, 'login', [request.password])
  let value: unknown
  try {
    value = await response.json()
  } catch (error) {
    throw new LoginFeedbackError(isTransportTimeout(error) ? 'timeout' : error instanceof TypeError ? 'network' : 'response_invalid', error)
  }
  const parsed = loginResponseSchema.safeParse(value)
  if (!parsed.success) throw new LoginFeedbackError('response_invalid')
  return parsed.data
}

export async function refreshAccessToken(refreshToken: string): Promise<RefreshResponse> {
  const response = await fetch(`${config.SEP_BASE_URL}/client/auth/refresh`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ refreshToken }),
  })
  if (!response.ok) throw await parseError(response, 'refresh', [refreshToken])
  return response.json() as Promise<RefreshResponse>
}

export async function getSubscriptions(accessToken: string): Promise<Subscription[]> {
  const data = await getJson<Subscription[]>('/client/subscriptions', accessToken, 'subscriptions')
  return normalizeSubscriptions(data)
}

/** SEP's enabled platform models provide display and billing metadata; employee authorization remains separate. */
export async function getEnabledModels(accessToken: string): Promise<ModelCatalogEntry[]> {
  return modelCatalogSchema.parse(await getJson<unknown>('/models/enabled', accessToken, 'model-catalog'))
}

const enterpriseModelConfigSchema = z.object({
  defaultChatModel: z.string().trim().min(1),
})

/** Read the enterprise session default used by the platform model-preference policy. */
export async function getEnterpriseModelConfig(accessToken: string): Promise<z.infer<typeof enterpriseModelConfigSchema>> {
  return enterpriseModelConfigSchema.parse(await getJson<unknown>('/enterprise/model-config', accessToken, 'model-config'))
}

/** Negotiate model-decided media specifications independently from employee skill artifacts. */
export async function getEmployeeRuntime(subscriptionId: string, accessToken: string): Promise<EmployeeRuntimeManifest> {
  const id = skillVersionIdSchema.parse(subscriptionId)
  const manifest = parseEmployeeRuntimeManifest(await getJson<unknown>(
    `/client/subscriptions/${encodeURIComponent(id)}/runtime?mediaProtocolVersion=3&skillArtifactProtocolVersion=1&videoProtocolVersion=3`, accessToken, 'subscriptions',
  ))
  if (manifest.subscriptionId !== id) throw new Error('Employee runtime subscription mismatch.')
  if (manifest.runtime.skillArtifactProtocolVersion !== 1 || manifest.runtime.skills.some(skill => skill.artifact === undefined)) {
    throw new Error('Employee runtime skill artifact negotiation failed.')
  }
  if (manifest.runtime.media !== undefined) {
    const media = sepMediaRuntimeSchema.safeParse(manifest.runtime.media)
    if (media.success) manifest.runtime.media = media.data
    else {
      log.warn('unsupported SEP media runtime omitted', { subscriptionId: id })
      delete manifest.runtime.media
    }
  }
  return manifest
}

export async function getEmploymentToken(
  request: EmploymentTokenRequest,
  signal?: AbortSignal,
): Promise<EmploymentTokenResponse> {
  const response = await fetch(`${config.SEP_BASE_URL}/client/auth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(request),
    signal,
  })
  if (!response.ok) throw await parseError(response, 'employment-token', [request.refreshToken], signal)
  return response.json() as Promise<EmploymentTokenResponse>
}

export function getEmployeeSkills(
  employeeId: string,
  accessToken: string,
): Promise<EmployeeSkillsResponse> {
  return getJson<EmployeeSkillsResponse>(
    `/enterprise/employees/${encodeURIComponent(employeeId)}/skills`,
    accessToken,
    'skills',
  )
}

export function previewSkill(versionId: string, accessToken: string): Promise<SkillPreviewResponse> {
  return getJson<SkillPreviewResponse>(
    `/enterprise/skill-versions/${encodeURIComponent(versionId)}/preview`,
    accessToken,
    'skills',
  )
}

export function getEmployeeStatus(accessToken: string): Promise<EmployeeStatus[]> {
  return getJson<EmployeeStatus[]>('/enterprise/employee-status', accessToken, 'subscriptions')
}

function notificationQueryString(params: NotificationQuery | NotificationCategoryQuery): string {
  const query = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) query.set(key, String(value))
  }
  return query.size ? `?${query.toString()}` : ''
}

export async function listNotifications(accessToken: string, params: NotificationQuery = {}): Promise<NotificationPage> {
  const query = notificationQueryString(notificationQuerySchema.parse(params))
  return notificationPageSchema.parse(await getJson<unknown>(`/notifications${query}`, accessToken, 'notifications'))
}

export async function getUnreadNotificationCount(accessToken: string, params: NotificationCategoryQuery = {}): Promise<{ count: number }> {
  const query = notificationQueryString(notificationCategoryQuerySchema.parse(params))
  return unreadNotificationCountSchema.parse(await getJson<unknown>(`/notifications/unread-count${query}`, accessToken, 'notifications'))
}

/** Notification writes return 204; do not try to decode a nonexistent JSON body. */
async function notificationCommand(path: string, method: 'POST' | 'DELETE', accessToken: string): Promise<void> {
  const signal = AbortSignal.timeout(15_000)
  const response = await fetch(`${config.SEP_BASE_URL}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Origin: config.SEP_WEB_ORIGIN,
    },
    signal,
  })
  if (!response.ok) throw await parseError(response, 'notifications', [accessToken], signal)
}

export async function markNotificationRead(notificationId: string, accessToken: string): Promise<void> {
  await notificationCommand(`/notifications/${encodeURIComponent(notificationIdSchema.parse(notificationId))}/read`, 'POST', accessToken)
}

export async function markAllNotificationsRead(accessToken: string, params: NotificationCategoryQuery = {}): Promise<void> {
  const query = notificationQueryString(notificationCategoryQuerySchema.parse(params))
  await notificationCommand(`/notifications/read-all${query}`, 'POST', accessToken)
}

export async function deleteNotification(notificationId: string, accessToken: string): Promise<void> {
  await notificationCommand(`/notifications/${encodeURIComponent(notificationIdSchema.parse(notificationId))}`, 'DELETE', accessToken)
}

export async function clearReadNotifications(accessToken: string, params: NotificationCategoryQuery = {}): Promise<void> {
  const query = notificationQueryString(notificationCategoryQuerySchema.parse(params))
  await notificationCommand(`/notifications/clear-read${query}`, 'DELETE', accessToken)
}

export async function uploadFile(input: UploadInput, accessToken: string): Promise<UploadFile> {
  const form = new FormData()
  form.append('file', new Blob([input.bytes], { type: input.contentType }), input.filename)
  const response = await fetch(`${config.SEP_BASE_URL}/upload/file`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${accessToken}` },
    body: form,
  })
  if (!response.ok) throw await parseError(response, 'upload', [accessToken])
  return response.json() as Promise<UploadFile>
}

export async function uploadFiles(inputs: UploadInput[], accessToken: string): Promise<UploadFile[]> {
  const form = new FormData()
  for (const input of inputs) {
    form.append('files', new Blob([input.bytes], { type: input.contentType }), input.filename)
  }
  const response = await fetch(`${config.SEP_BASE_URL}/upload/files`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${accessToken}` },
    body: form,
  })
  if (!response.ok) throw await parseError(response, 'upload', [accessToken])
  return response.json() as Promise<UploadFile[]>
}

export async function refreshUploadUrl(key: string, accessToken: string): Promise<UploadFile> {
  return postJson<UploadFile>(`/upload/refresh-url?key=${encodeURIComponent(key)}`, {}, accessToken, 'upload')
}

/**
 * Web pages resolve root-relative image paths against their own origin. The Electron
 * renderer is loaded from file://, so resolve platform-provided asset paths here,
 * before the data crosses the IPC boundary. The platform currently stores user and
 * enterprise images as paths such as /api/users/avatars/... and /api/enterprise/logos/....
 */
export function resolvePlatformAssetUrl(value: string | null | undefined): string | null | undefined {
  if (value == null || value.length === 0) return value
  try {
    const baseUrl = value.startsWith('/assets/') ? config.SEP_ASSET_BASE_URL : config.SEP_BASE_URL
    const resolved = new URL(value, baseUrl)
    if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') return value
    return resolved.href
  } catch {
    return value
  }
}

type PlatformAvatarAsset = NonNullable<EnterpriseOverview['employees'][number]['avatarAsset']>
type PlatformSubscriptionAvatarAsset = NonNullable<Subscription['template']['avatarAsset']>

function normalizeAvatarAsset<T extends PlatformAvatarAsset | PlatformSubscriptionAvatarAsset>(asset: T | null | undefined): T | null | undefined {
  if (asset == null) return asset
  return {
    ...asset,
    portraitUrl: resolvePlatformAssetUrl(asset.portraitUrl) ?? asset.portraitUrl,
    faceUrl: resolvePlatformAssetUrl(asset.faceUrl) ?? asset.faceUrl,
  }
}

function normalizeEnterpriseOrganization(data: EnterpriseOrganization): EnterpriseOrganization {
  return {
    ...data,
    enterprise: {
      ...data.enterprise,
      logo: resolvePlatformAssetUrl(data.enterprise.logo) ?? null,
    },
    employees: data.employees.map(employee => ({
      ...employee,
      avatar: resolvePlatformAssetUrl(employee.avatar) ?? null,
      ...(employee.avatarAsset === undefined ? {} : { avatarAsset: normalizeAvatarAsset(employee.avatarAsset) }),
    })),
    members: data.members.map(member => ({
      ...member,
      avatar: resolvePlatformAssetUrl(member.avatar) ?? null,
      ...(member.avatarAsset === undefined ? {} : { avatarAsset: normalizeAvatarAsset(member.avatarAsset) }),
    })),
  }
}

function normalizeEnterpriseOverview(data: EnterpriseOverview): EnterpriseOverview {
  return {
    ...data,
    enterprise: {
      ...data.enterprise,
      logo: resolvePlatformAssetUrl(data.enterprise.logo) ?? null,
    },
    employees: data.employees.map(employee => ({
      ...employee,
      avatar: resolvePlatformAssetUrl(employee.avatar) ?? null,
      ...(employee.avatarAsset === undefined ? {} : { avatarAsset: normalizeAvatarAsset(employee.avatarAsset) }),
    })),
  }
}

function normalizeSubscriptions(data: Subscription[]): Subscription[] {
  return data.map(subscription => ({
    ...subscription,
    template: {
      ...subscription.template,
      avatar: resolvePlatformAssetUrl(subscription.template.avatar) ?? null,
      ...(subscription.template.avatarAsset === undefined
        ? {}
        : { avatarAsset: normalizeAvatarAsset(subscription.template.avatarAsset) }),
    },
  }))
}

function normalizeClientProfile(data: ClientProfile): ClientProfile {
  return {
    ...data,
    user: {
      ...data.user,
      avatar: resolvePlatformAssetUrl(data.user.avatar) ?? null,
    },
    enterprise: data.enterprise
      ? { ...data.enterprise, logo: resolvePlatformAssetUrl(data.enterprise.logo) ?? null }
      : null,
  }
}

function normalizeUserAvatarUpload(data: UserAvatarUploadResponse): UserAvatarUploadResponse {
  return { ...data, avatar: resolvePlatformAssetUrl(data.avatar) ?? data.avatar }
}

function normalizeEnterpriseLogoUpload(data: EnterpriseLogoUploadResponse): EnterpriseLogoUploadResponse {
  return { ...data, logo: resolvePlatformAssetUrl(data.logo) ?? data.logo }
}

/** Enterprise scope is resolved by SEP from the access token, never from caller input. */
export async function getEnterpriseOrganization(accessToken: string): Promise<EnterpriseOrganization> {
  const data = enterpriseOrganizationSchema.parse(await getJson('/enterprise/organization', accessToken, 'organization'))
  return normalizeEnterpriseOrganization(data)
}

export async function getPlatformEmployees(
  accessToken: string,
  params: { keyword?: string; capabilityId?: string; functionalCategory?: string; page?: number; pageSize?: number; sort?: 'updatedAt_desc' | 'createdAt_desc' | 'name_asc' } = {},
): Promise<PlatformEmployeePage> {
  const query = platformQuery(params)
  const page = platformEmployeePageSchema.parse(await getJson('/client/platform-employees' + query, accessToken, 'employee-directory'))
  return { ...page, items: page.items.map(employee => ({
    ...employee,
    avatar: resolvePlatformAssetUrl(employee.avatar),
    avatarAsset: normalizeAvatarAsset(employee.avatarAsset),
  })) }
}

export async function getAllPlatformEmployees(accessToken: string): Promise<PlatformEmployeePage['items']> {
  const employees = new Map<string, PlatformEmployeePage['items'][number]>()
  let page = 1
  for (;;) {
    const result = await getPlatformEmployees(accessToken, { page, pageSize: 100, sort: 'updatedAt_desc' })
    for (const employee of result.items) employees.set(employee.employeeId, employee)
    if (!result.hasNextPage) return [...employees.values()]
    page += 1
  }
}

export async function createEmployeeAccessRequest(
  request: EmployeeAccessRequestInput,
  idempotencyKey: string,
  accessToken: string,
): Promise<EmployeeAccessRequest> {
  const body = employeeAccessRequestInputSchema.parse(request)
  const key = idempotencyKeySchema.parse(idempotencyKey)
  return employeeAccessRequestSchema.parse(await postJson('/client/employee-access-requests', body, accessToken, 'employee-access-requests', key))
}

export async function getEmployeeAccessRequest(requestId: string, accessToken: string): Promise<EmployeeAccessRequest> {
  return employeeAccessRequestSchema.parse(await getJson('/client/employee-access-requests/' + encodeURIComponent(requestId), accessToken, 'employee-access-requests'))
}

export async function getEnterpriseOverview(accessToken: string): Promise<EnterpriseOverview> {
  const data = enterpriseOverviewSchema.parse(await getJson('/enterprise/overview', accessToken, 'overview'))
  return normalizeEnterpriseOverview(data)
}

export async function getClientProfile(accessToken: string): Promise<ClientProfile> {
  return normalizeClientProfile(clientProfileSchema.parse(await getJson('/client/profile', accessToken, 'profile')))
}

/** Account writes are not automatically retried, including mail requests and password changes. */
async function writeAccount(path: string, accessToken: string, method: 'PATCH' | 'POST',
  body: unknown, secrets: readonly string[] = []): Promise<unknown> {
  const sanitizedSecrets = [accessToken, ...secrets]
  const response = await fetch(`${config.SEP_BASE_URL}${path}`, {
    method, redirect: 'error', signal: AbortSignal.timeout(20_000),
    headers: { Authorization: `Bearer ${accessToken}`, Origin: config.SEP_WEB_ORIGIN, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }).catch(error => {
    const diagnostic = transportApiDiagnostic(error, 'profile', sanitizedSecrets)
    throw new AuthApiError({ statusCode: 0, message: '无法确认平台是否已处理，请先刷新状态再试。', diagnostic }, 'profile')
  })
  if (!response.ok) throw await parseError(response, 'profile', sanitizedSecrets)
  return response.json()
}

export async function getAccountProfile(accessToken: string): Promise<AccountProfile> {
  return accountProfileSchema.parse(await getJson('/users/me', accessToken, 'profile', AbortSignal.timeout(15_000)))
}

export async function updateAccountName(input: AccountNameInput, accessToken: string): Promise<AccountProfile> {
  return accountProfileSchema.parse(await writeAccount('/users/me', accessToken, 'PATCH', { name: input.name }))
}

export async function requestAccountEmailVerification(accessToken: string): Promise<AccountMessage> {
  return accountMessageSchema.parse(await writeAccount('/auth/email/verification/request', accessToken, 'POST', {}))
}

export async function requestAccountEmailChange(input: AccountEmailChangeInput, accessToken: string): Promise<AccountMessage> {
  return accountMessageSchema.parse(await writeAccount('/auth/email/change/request', accessToken, 'POST', input,
    input.currentPassword ? [input.currentPassword] : []))
}

export async function changeAccountPassword(input: AccountPasswordInput, accessToken: string): Promise<AccountPasswordResult> {
  return accountPasswordResultSchema.parse(await writeAccount('/auth/password/change', accessToken, 'POST', input,
    [input.currentPassword, input.newPassword]))
}

export async function uploadUserAvatar(input: UploadInput, accessToken: string): Promise<UserAvatarUploadResponse> {
  return normalizeUserAvatarUpload(userAvatarUploadResponseSchema.parse(await postMultipart('/users/me/avatar', validateImageInput(input), accessToken, 'profile')))
}

export async function uploadEnterpriseLogo(input: UploadInput, accessToken: string): Promise<EnterpriseLogoUploadResponse> {
  return normalizeEnterpriseLogoUpload(enterpriseLogoUploadResponseSchema.parse(await postMultipart('/enterprise/logo', validateImageInput(input), accessToken, 'profile')))
}

export async function createPersonalRecharge(
  request: PersonalRechargeRequest, accessToken: string,
): Promise<PersonalRechargeOrder> {
  const body = personalRechargeRequestSchema.parse(request)
  return personalRechargeOrderSchema.parse(await postJson('/personal-wallet/recharge', body, accessToken, 'personal-wallet'))
}

export async function getPersonalRecharge(orderNo: string, accessToken: string): Promise<PersonalRechargeStatusResponse> {
  const order = personalRechargeQuerySchema.parse(orderNo)
  return personalRechargeStatusResponseSchema.parse(await getJson(`/personal-wallet/recharge/${encodeURIComponent(order)}`, accessToken, 'personal-wallet'))
}

export async function reconcilePersonalRecharge(
  orderNo: string, accessToken: string,
): Promise<PersonalRechargeReconcileResult> {
  const order = personalRechargeQuerySchema.parse(orderNo)
  return personalRechargeReconcileSchema.parse(await postJson(`/personal-wallet/recharge/${encodeURIComponent(order)}/reconcile`, {}, accessToken, 'personal-wallet'))
}

export async function getMyComputeAllowance(accessToken: string): Promise<ComputeAllowance> {
  return computeAllowanceSchema.parse(await getJson('/compute-credit/my-allowance', accessToken, 'compute-credit'))
}

export async function getPersonalWallet(accessToken: string): Promise<PersonalWallet> {
  return personalWalletSchema.parse(await getJson('/personal-wallet', accessToken, 'personal-wallet'))
}

export async function getPersonalWalletTransactions(
  accessToken: string, params: ComputePageQuery,
): Promise<WalletTransactionsPage> {
  const query = platformQuery(computePageQuerySchema.parse(params))
  return walletTransactionsPageSchema.parse(
    await getJson('/personal-wallet/transactions' + query, accessToken, 'personal-wallet'),
  )
}

export async function getComputeUsageRecords(
  accessToken: string, params: ComputeUsageQuery,
): Promise<ComputeUsageRecordsPage> {
  const query = platformQuery(computeUsageQuerySchema.parse(params))
  return computeUsageRecordsPageSchema.parse(
    await getJson('/compute-credit/usage-records' + query, accessToken, 'compute-credit'),
  )
}

export async function getComputeUsageBreakdown(
  accessToken: string, days: number,
): Promise<ComputeUsageBreakdown> {
  const validDays = computeBreakdownDaysSchema.parse(days)
  const query = platformQuery({ days: validDays })
  return computeUsageBreakdownSchema.parse(
    await getJson('/compute-credit/usage-breakdown' + query, accessToken, 'compute-credit'),
  )
}

/** One save creates and submits a version. The caller must retain this key for retries. */
export async function createPersonalSkillVersion(
  request: PersonalSkillVersionRequest, idempotencyKey: string, accessToken: string,
): Promise<SkillVersion> {
  const body = personalSkillVersionRequestSchema.parse(request)
  const key = idempotencyKeySchema.parse(idempotencyKey)
  const response = await postJson<unknown>('/enterprise/skill-versions', body, accessToken, 'skills', key)
  const result = personalSkillSubmissionResponseSchema
    .refine(value => value.capabilityId === body.capabilityId, { path: ['capabilityId'] })
    .refine(value => value.parentVersionId === body.parentVersionId, { path: ['parentVersionId'] })
    .refine(value => value.content === body.content, { path: ['content'] })
    .safeParse(response)
  if (!result.success) {
    log.error('personal skill upload result invalid', {
      idempotencyKey: key, phase: 'response-validation',
      issues: result.error.issues.slice(0, 12).map(issue => ({ field: issue.path.join('.'), code: issue.code })),
    })
    throw new SkillSubmissionResponseError()
  }
  const version = result.data
  log.info('personal skill upload result validated', {
    idempotencyKey: key, versionId: version.id, capabilityId: version.capabilityId,
    parentVersionId: version.parentVersionId, scope: version.scope,
    reviewStatus: version.status, enterpriseId: version.enterpriseId,
    submittedAt: version.submittedAt,
  })
  return version
}

function platformQuery(params: object): string {
  const query = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) query.set(key, String(value))
  }
  return query.size ? '?' + query.toString() : ''
}

/** capabilityId is required to avoid the legacy enterprise-only listing semantics. */
export async function listSkillVersions(params: SkillVersionQuery, accessToken: string, signal?: AbortSignal): Promise<SkillVersion[]> {
  const query = platformQuery(skillVersionQuerySchema.parse(params))
  return skillVersionListSchema.parse(await getJson('/enterprise/skill-versions' + query, accessToken, 'skills', signal))
}

export async function listSkillVersionReviews(
  accessToken: string, params: SkillVersionReviewQuery = {},
): Promise<SkillVersionReviewPage> {
  const query = platformQuery(skillVersionReviewQuerySchema.parse(params))
  return skillVersionReviewPageSchema.parse(await getJson('/enterprise/skill-version-reviews' + query, accessToken, 'skills'))
}

/** Admin-only on SEP. Never retry a review automatically after a lost response. */
export async function reviewSkillVersion(
  versionId: string, request: SkillVersionReviewRequest, accessToken: string,
): Promise<SkillVersion> {
  const id = encodeURIComponent(skillVersionIdSchema.parse(versionId))
  const body = skillVersionReviewRequestSchema.parse(request)
  return skillVersionSchema.parse(await postJson('/enterprise/skill-versions/' + id + '/review', body, accessToken, 'skills'))
}
