import { runtimeConfig } from './runtime-config'

export const DEFAULT_MESSAGES_MAX_TOKENS = 64000

/** Positive integer output budget for Claude Messages; invalid values fall back safely to default. */
export function resolveMessagesMaxTokens(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env['SEP_MESSAGES_MAX_TOKENS'] ?? env['MESSAGES_MAX_TOKENS']
  if (raw === undefined) return DEFAULT_MESSAGES_MAX_TOKENS
  const trimmed = raw.trim()
  if (!/^\d+$/.test(trimmed)) return DEFAULT_MESSAGES_MAX_TOKENS
  const value = Number(trimmed)
  return Number.isSafeInteger(value) && value > 0 ? value : DEFAULT_MESSAGES_MAX_TOKENS
}

/** Mock video is opt-in even in development; only the exact value enables it. */
export function isVideoMockEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  assertVideoMode(env)
  return env['SEP_VIDEO_MOCK_ENABLED'] === 'true'
}
function assertVideoMode(env: NodeJS.ProcessEnv): void {
  if (env['SEP_VIDEO_MOCK_ENABLED'] === 'true' && env['SEP_VIDEO_REAL_ENABLED'] === 'true') throw new Error('Video mock and real modes are mutually exclusive.')
}
export function isVideoRealEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  assertVideoMode(env)
  const value = env['SEP_VIDEO_REAL_ENABLED']
  if (value === undefined || value === '') return env['SEP_VIDEO_MOCK_ENABLED'] !== 'true'
  return value === 'true'
}

const SEP_BASE_URL = (process.env['SEP_BASE_URL'] || runtimeConfig.sepBaseUrl).replace(/\/+$/, '')

/**
 * Built-in employee portraits are served by the web origin, while uploaded
 * company/user images are served by the API origin. Local SEP development uses
 * port 3000 for the web app and 3001 for the API; production uses one origin.
 */
function deriveAssetBaseUrl(baseUrl: string): string {
  try {
    const url = new URL(baseUrl)
    if ((url.hostname === 'localhost' || url.hostname === '127.0.0.1') && url.port === '3001') {
      return `${url.protocol}//${url.hostname}:3000`
    }
    return url.origin
  } catch {
    return baseUrl
  }
}

const SEP_ASSET_BASE_URL = (
  process.env['SEP_ASSET_BASE_URL'] || deriveAssetBaseUrl(SEP_BASE_URL)
).replace(/\/+$/, '')

const SEP_WEB_ORIGIN = new URL(
  process.env['SEP_WEB_ORIGIN'] || deriveAssetBaseUrl(SEP_BASE_URL),
).origin

export const config = {
  SEP_VIDEO_MOCK_ENABLED: isVideoMockEnabled(),
  SEP_VIDEO_REAL_ENABLED: isVideoRealEnabled(),
  SEP_BASE_URL,
  SEP_API_BASE_URL: SEP_BASE_URL,
  SEP_ASSET_BASE_URL,
  // Notification action links target the Web application, never a configured asset CDN.
  SEP_WEB_BASE_URL: (process.env['SEP_WEB_BASE_URL'] || deriveAssetBaseUrl(SEP_BASE_URL)).replace(/\/+$/, ''),
  SEP_WEB_ORIGIN,
  SEP_GATEWAY_URL: process.env['SEP_GATEWAY_URL'] || runtimeConfig.gatewayUrl || `${SEP_BASE_URL}/gateway/v1`,
  MESSAGES_MAX_TOKENS: resolveMessagesMaxTokens(),
  CLIENT_VERSION: process.env['npm_package_version'] || process.env['SEP_CLIENT_VERSION'] || '1.0.0',
  RELEASE_CHANNEL: runtimeConfig.channel,
  RELEASE_ENVIRONMENT: runtimeConfig.environment,
  BUILD_TIME: runtimeConfig.buildTime,
  EMPLOYMENT_TOKEN_REFRESH_BEFORE_MS: 5 * 60 * 1000,
  isDevelopment: process.env['NODE_ENV'] === 'development',
} as const
