import { liveQuery } from 'dexie'
import { readPendingArtworkSave } from '../repositories/artworkSyncRepository'
import { isConnectionFailure } from './editSessionService'

const IDLE_MS = 15_000
const MAX_WAIT_MS = 120_000
const RETRY_DELAYS_MS = [1_000, 2_000, 4_000, 8_000, 16_000]

const sameChange = (left, right) => left?.changedAt === right?.changedAt && left?.localVersion === right?.localVersion

export function observeArtworkAutosync(uid, artworkId, save) {
  let disposed = false
  let running = false
  let work = null
  let firstChangeAt
  let timer
  let retryCount = 0
  let retryAt
  let paused = false
  const read = () => readPendingArtworkSave(uid, artworkId)

  function schedule() {
    clearTimeout(timer)
    if (disposed || running || paused || !work || !navigator.onLine) return
    const due = retryAt ?? Math.min(work.changedAt + IDLE_MS, firstChangeAt + MAX_WAIT_MS)
    timer = setTimeout(attempt, Math.max(0, due - Date.now()))
  }

  function resetRetry() {
    retryCount = 0
    retryAt = undefined
    paused = false
  }

  function observe(next) {
    const changed = !sameChange(work, next)
    work = next
    if (!changed) return
    if (!next) {
      firstChangeAt = undefined
      resetRetry()
    } else {
      firstChangeAt ??= Math.min(next.changedAt, Date.now())
      if (paused) resetRetry()
    }
    schedule()
  }

  async function attempt() {
    if (disposed || running || paused || !work || !navigator.onLine) return
    running = true
    retryAt = undefined
    const started = work
    const startedAt = firstChangeAt
    firstChangeAt = undefined
    try {
      const saved = await save()
      if (disposed) return
      const remaining = await read()
      observe(remaining)
      if (disposed || !work) return
      if (saved?.error) {
        firstChangeAt = Math.min(firstChangeAt ?? startedAt, startedAt)
        const delay = RETRY_DELAYS_MS[retryCount]
        paused = !isConnectionFailure(saved.error) || delay === undefined
        if (!paused) {
          retryCount++
          retryAt = Date.now() + delay
        }
      } else {
        resetRetry()
        // A retry can commit the older frozen request while the latest edit is still pending.
        const advanced = remaining.ackLocalVersion !== started.ackLocalVersion
        paused = !saved || (!advanced && sameChange(started, work))
        if (remaining.ackLocalVersion < started.localVersion) {
          firstChangeAt = Math.min(firstChangeAt ?? startedAt, startedAt)
        }
      }
      firstChangeAt ??= Math.min(work.changedAt, Date.now())
    } catch {
      // Keep the durable queue if the local store cannot be read.
      paused = true
    } finally {
      running = false
      schedule()
    }
  }

  function online() {
    resetRetry()
    if (work) retryAt = Date.now()
    schedule()
  }

  function offline() {
    clearTimeout(timer)
  }

  function focus() {
    if (paused && work) online()
  }

  const subscription = liveQuery(read).subscribe({ next: observe, error: offline })
  window.addEventListener('online', online)
  window.addEventListener('offline', offline)
  window.addEventListener('focus', focus)
  return () => {
    disposed = true
    subscription.unsubscribe()
    offline()
    window.removeEventListener('online', online)
    window.removeEventListener('offline', offline)
    window.removeEventListener('focus', focus)
  }
}
