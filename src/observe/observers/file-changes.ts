/**
 * File change observer — watches directories for filesystem changes using native fs.watch.
 */

import { randomUUID } from 'node:crypto'
import { existsSync, watch as fsWatch } from 'node:fs'
import { extname, join } from 'node:path'
import type { Observer } from '../observer.js'
import { ObservationType } from '../types.js'
import type { Observation, ObserverConfig } from '../types.js'
import { buildTags, formatTag } from '../tags.js'
import type { createDailyLogWriter } from '../daily-log-writer.js'
import type { createPrivacyFilter } from '../privacy-filter.js'
import { logger } from '../../shared/logger.js'

/** Initial backoff before re-arming a watcher handle that errored on an existing dir. */
export const DEFAULT_WATCH_REARM_BACKOFF_MS = 2_000
const MAX_WATCH_REARM_BACKOFF_MS = 60_000

const IGNORED_SEGMENTS = new Set([
  'node_modules',
  '.git',
  '.ssh',
  '.hg',
  '.svn',
  '.DS_Store',
  '__pycache__',
  '.next',
  '.turbo',
  'dist',
  // Python / build / tooling dirs whose churn floods the daily logs (e.g. a
  // session's .venv site-packages renames produced ~4,600 useless index chunks).
  '.venv',
  'venv',
  'site-packages',
  '.pytest_cache',
  '.mypy_cache',
  '.tox',
  '.gradle',
  'target',
  'build',
  'vendor',
  '.cache',
  'coverage',
])

export interface FileWatcher {
  watch(
    dir: string,
    options: { recursive: boolean },
    callback: (event: string, filename: string | null) => void,
    onError?: (err: NodeJS.ErrnoException) => void,
  ): { close(): void }
}

/** Default watcher using native fs.watch */
export function createNativeFileWatcher(): FileWatcher {
  return {
    watch(dir, options, callback, onError) {
      const handle = fsWatch(dir, { recursive: options.recursive }, callback)
      // Always attach an 'error' listener: on Windows a deleted or locked
      // watched folder emits EPERM on the FSWatcher, which becomes a fatal
      // uncaughtException if unhandled.
      handle.on('error', (err) => {
        onError?.(err as NodeJS.ErrnoException)
      })
      return handle
    },
  }
}

export interface ResilientWatchPool {
  arm(dir: string, onEvent: (event: string, filename: string | null) => void): boolean
  activeCount(): number
  stop(): void
}

export interface ResilientWatchPoolOptions {
  readonly watcher: FileWatcher
  readonly log: Pick<ReturnType<typeof logger.child>, 'warn' | 'error'>
  readonly rearmBackoffMs?: number
  readonly dirExists?: (dir: string) => boolean
  readonly failureMessage?: string
}

/**
 * Shared watcher lifecycle for observers using `FileWatcher`:
 * - attaches an error callback to every watched dir
 * - on error: logs one WARN (dir, code), closes the broken handle, then
 *   re-arms after exponential backoff if the directory still exists, or drops
 *   it if not — never throws.
 */
export function createResilientWatchPool(options: ResilientWatchPoolOptions): ResilientWatchPool {
  const {
    watcher,
    log,
    rearmBackoffMs = DEFAULT_WATCH_REARM_BACKOFF_MS,
    dirExists = existsSync,
    failureMessage = 'Failed to watch directory',
  } = options

  const handles = new Map<string, { close(): void }>()
  const rearmTimers = new Map<string, ReturnType<typeof setTimeout>>()
  const rearmAttempts = new Map<string, number>()
  let stopped = false

  function arm(dir: string, onEvent: (event: string, filename: string | null) => void): boolean {
    if (stopped) return false
    let handled = false
    let handle: { close(): void } | null = null

    const onError = (err: NodeJS.ErrnoException): void => {
      if (handled || stopped) return
      if (handle !== null && handles.get(dir) !== handle) return
      handled = true
      if (handle !== null) {
        handles.delete(dir)
      }
      const code = err?.code ?? 'UNKNOWN'
      log.warn({ dir, code, err }, 'File watcher error; closing handle')
      if (handle !== null) {
        try {
          handle.close()
        } catch {
          /* broken handle may already be closed */
        }
      }

      const existingTimer = rearmTimers.get(dir)
      if (existingTimer !== undefined) {
        clearTimeout(existingTimer)
        rearmTimers.delete(dir)
      }

      let exists = false
      try {
        exists = dirExists(dir)
      } catch {
        exists = false
      }
      if (!exists) {
        rearmAttempts.delete(dir)
        return
      }

      const attempt = (rearmAttempts.get(dir) ?? 0) + 1
      rearmAttempts.set(dir, attempt)
      const delayMs = Math.min(rearmBackoffMs * 2 ** (attempt - 1), MAX_WATCH_REARM_BACKOFF_MS)
      const timer = setTimeout(() => {
        rearmTimers.delete(dir)
        if (stopped) return
        let stillExists = false
        try {
          stillExists = dirExists(dir)
        } catch {
          stillExists = false
        }
        if (!stillExists) {
          rearmAttempts.delete(dir)
          return
        }
        arm(dir, onEvent)
      }, delayMs)
      ;(timer as { unref?: () => void }).unref?.()
      rearmTimers.set(dir, timer)
    }

    try {
      handle = watcher.watch(
        dir,
        { recursive: true },
        (event, filename) => {
          rearmAttempts.delete(dir)
          onEvent(event, filename)
        },
        onError,
      )
      if (!handled && !stopped) {
        handles.set(dir, handle)
      } else {
        try {
          handle.close()
        } catch {
          /* ignore */
        }
      }
      return true
    } catch (err) {
      log.error({ err, dir }, failureMessage)
      return false
    }
  }

  return {
    arm,
    activeCount(): number {
      return handles.size
    },
    stop(): void {
      stopped = true
      for (const timer of rearmTimers.values()) {
        clearTimeout(timer)
      }
      rearmTimers.clear()
      rearmAttempts.clear()
      for (const handle of handles.values()) {
        try {
          handle.close()
        } catch {
          /* ignore */
        }
      }
      handles.clear()
    },
  }
}

export interface FileChangeObserverOptions {
  readonly watcher?: FileWatcher
  readonly logWriter: ReturnType<typeof createDailyLogWriter>
  readonly privacyFilter: ReturnType<typeof createPrivacyFilter>
  readonly config: ObserverConfig
  readonly debounceMs?: number
  readonly rearmBackoffMs?: number
  readonly dirExists?: (dir: string) => boolean
}

function isIgnoredPath(filename: string): boolean {
  // Split on both separators — watcher events carry `\` paths on win32.
  const segments = filename.split(/[\\/]/)
  return segments.some((s) => IGNORED_SEGMENTS.has(s))
}

export function createFileChangeObserver(
  options: FileChangeObserverOptions,
): Observer & { getWatchedDirs(): readonly string[] } {
  const {
    watcher = createNativeFileWatcher(),
    logWriter,
    privacyFilter,
    config,
    debounceMs = 500,
    rearmBackoffMs = DEFAULT_WATCH_REARM_BACKOFF_MS,
    dirExists = existsSync,
  } = options

  const log = logger.child({ observer: 'file-change' })
  const dirs = config.directories ?? []
  let watchPool: ResilientWatchPool | null = null
  let running = false
  const debounceTimers = new Map<string, ReturnType<typeof setTimeout>>()

  function createObservation(dir: string, event: string, filename: string): Observation {
    const ext = extname(filename).replace('.', '')
    const tags = buildTags(ObservationType.FileChange, dir)
    if (ext) {
      tags.push(formatTag('ext', ext))
    }

    return {
      id: randomUUID(),
      type: ObservationType.FileChange,
      timestamp: new Date().toISOString(),
      source: dir,
      content: `${event}: ${filename}`,
      tags,
    }
  }

  function handleEvent(dir: string, event: string, filename: string | null): void {
    if (!filename) return
    if (isIgnoredPath(filename)) return

    const fullPath = join(dir, filename)
    if (privacyFilter.isPathExcluded(fullPath)) return

    const key = `${dir}:${filename}`
    const existing = debounceTimers.get(key)
    if (existing !== undefined) {
      clearTimeout(existing)
    }

    debounceTimers.set(
      key,
      setTimeout(() => {
        debounceTimers.delete(key)
        const observation = createObservation(dir, event, filename)
        logWriter.write(observation)
      }, debounceMs),
    )
  }

  return {
    type: ObservationType.FileChange,
    name: 'file-change-observer',

    start(): void {
      if (running || dirs.length === 0) return

      const pool = createResilientWatchPool({
        watcher,
        log,
        rearmBackoffMs,
        dirExists,
        failureMessage: 'Failed to watch directory',
      })

      for (const dir of dirs) {
        pool.arm(dir, (event, filename) => {
          handleEvent(dir, event, filename)
        })
      }

      if (pool.activeCount() > 0) {
        watchPool = pool
        running = true
      } else {
        pool.stop()
      }
    },

    stop(): void {
      watchPool?.stop()
      watchPool = null

      for (const timer of debounceTimers.values()) {
        clearTimeout(timer)
      }
      debounceTimers.clear()

      running = false
    },

    isRunning(): boolean {
      return running
    },

    getWatchedDirs(): readonly string[] {
      return dirs
    },
  }
}
