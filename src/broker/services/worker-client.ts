/**
 * Which model backend runs the think-only learning steps: isolated cwd, deny-all, one prompt, one
 * text answer. `SCNS_WORKER_BACKEND` chooses, explicitly; nothing is auto-detected. Callers that
 * need an agent to act (agent-spawner) use `createAcpClient` directly.
 */

import { logger } from '../../shared/logger.js'
import { createAcpClient } from './acp-client.js'
import type { AcpClient, AcpClientOptions } from './acp-client.js'
import { createClaudeWorkerClient } from './claude-worker-client.js'

const log = logger.child({ module: 'worker-client' })

export type WorkerBackend = 'copilot' | 'claude'

export interface WorkerBackendChoice {
  readonly backend: WorkerBackend
  /** The value that was set, when it names no backend and copilot was used instead. */
  readonly unknownValue?: string
}

export function resolveWorkerBackend(
  env: Readonly<Record<string, string | undefined>> = process.env,
): WorkerBackendChoice {
  const value = env['SCNS_WORKER_BACKEND']?.trim() ?? ''
  if (value === 'claude' || value === 'copilot') return { backend: value }
  return value === '' ? { backend: 'copilot' } : { backend: 'copilot', unknownValue: value }
}

let warnedUnknown = false

export function createWorkerClient(options: AcpClientOptions): AcpClient {
  const { backend, unknownValue } = resolveWorkerBackend()
  if (unknownValue !== undefined && !warnedUnknown) {
    warnedUnknown = true
    log.warn({ value: unknownValue }, 'unknown SCNS_WORKER_BACKEND; using copilot')
  }
  return backend === 'claude' ? createClaudeWorkerClient(options) : createAcpClient(options)
}
