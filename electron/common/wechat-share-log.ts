import { logger } from './logger'

export const wechatShareLogScope = 'wechat-share'
const log = logger.child(wechatShareLogScope)

type Stage =
  | 'activation_cold' | 'activation_running' | 'activation_expired' | 'activation_ambiguous'
  | 'pipe_connecting' | 'pipe_connected' | 'pipe_archive_received' | 'pipe_timeout' | 'pipe_error'
  | 'pipe_closed' | 'pipe_invalid_frame' | 'pipe_consumer_failed' | 'pipe_ack_queued' | 'pipe_nack_queued'
  | 'archive_valid' | 'archive_invalid' | 'archive_validation_aborted'
  | 'inbox_busy' | 'workspace_transition' | 'no_active_workspace' | 'workspace_changed'
  | 'duplicate_archive' | 'inbox_occupied' | 'inbox_received' | 'inbox_waiting_for_login' | 'inbox_claimed'
  | 'share_available_triggered' | 'preview_requested' | 'preview_prepared' | 'preview_failed'

/** Never pass activation IDs, filenames, content, or exception details to this journal. */
export function recordWechatShare(stage: Stage): void {
  log.info(stage)
}
