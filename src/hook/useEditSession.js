import { useCallback, useEffect, useRef, useState } from 'react'
import { bindArtworkAccess, callEditSession, claimArtworkTab, EDIT_SESSION_INVALIDATED, getArtworkKind, getDeviceId,
  isConnectionFailure, readTabGrant, readTabRelease, storeTabGrant, storeTabRelease } from '../services/editSessionService'
import { canResumeVerifiedEpoch, checkSyncEpoch, discardUnpreparedSessionSave, getSyncConfirmation, isOversizeFailure, readArtworkSync, readPendingArtworkSave,
  startSyncEpoch } from '../repositories/artworkSyncRepository'
import { finishLocalRecovery, preserveRevokedArtwork, protectRecoveryWork, RECOVERY_MESSAGE } from '../repositories/recoveryDraftRepository'
import { scopedAuth } from '../repositories/artworkRepository'
import { loadServerArtworkSnapshot, reconcileArtworkReceipt, recoverAndReleaseSettledSession, registerServerArtwork,
  retryOversizeArtwork, syncArtwork, syncBaseline } from '../services/artworkSyncService'
import { withCanvasSaved } from '../services/pendingCanvasChanges'
import { observeArtworkAutosync } from '../services/artworkAutosync'

const initial = { status: 'checking', busy: true, message: '' }

export function useEditSession(uid, artworkId, snapshotOnly = false) {
  const [view, setView] = useState(initial)
  const actions = useRef(null)
  const saveAutomatically = useCallback(() => actions.current?.startAutosync(), [])
  useEffect(() => {
    let disposed = false
    let busy = false
    let running
    let leaving = false
    let pendingRelease = null
    let pendingLocalPublication = false
    let status = 'checking'
    let proof = null
    let unlock = null
    let verifiedEditing = false
    let serverVerified = false
    let takeover = null
    let showDrafts = false
    let revocation = null
    let refreshQueued = false
    let releasedWithoutEditing = false
    let canvasEpoch = 0
    const access = bindArtworkAccess(uid, artworkId, {
      pending: () => Boolean(proof || unlock || pendingLocalPublication || status === 'local'),
      finish: finishNavigation,
    })
    function publish(next, message = '') {
      if (disposed) return
      status = next
      const editing = !snapshotOnly && next === 'editing'
      access.setWritable(!snapshotOnly && (next === 'local' || editing))
      access.setSyncing(editing && serverVerified && !revocation)
      setView({ status, busy, message, takeover: next === 'occupied' ? takeover : null, canvasEpoch,
        proof: editing ? proof : null, showDrafts })
    }
    function dropLock() {
      unlock?.()
      unlock = null
    }
    async function takeLock() {
      if (unlock) return true
      const release = await claimArtworkTab(uid, artworkId)
      if (disposed) { release?.(); return false }
      unlock = release
      return Boolean(unlock)
    }
    async function preserveInvalidated(previous) {
      // 같은 브라우저의 편집 탭이 마지막 획을 아직 저장 중일 수 있다.
      if (snapshotOnly && !await takeLock()) {
        return publish('snapshot', '이 브라우저의 작업 초안은 기존 편집 탭에서 보존합니다.')
      }
      revocation = previous
      access.setSyncing(false)
      // 현재 획과 PNG를 로컬에 확정한 뒤에만 초안을 만들고 업로드 대기열을 격리한다.
      if (verifiedEditing && unlock) access.setWritable(true)
      try {
        const draftId = await withCanvasSaved(() => {
          publish('revoked', RECOVERY_MESSAGE)
          return preserveRevokedArtwork(uid, artworkId, previous)
        })
        verifiedEditing = false
        storeTabGrant(uid, artworkId, null)
        proof = null
        revocation = null
        dropLock()
        showDrafts ||= Boolean(draftId)
        publish('revoked', RECOVERY_MESSAGE)
      } catch (error) {
        const message = error.code === 'canvas/save-failed'
          ? '편집 권한이 무효화되었습니다. 미저장 획을 보존하려면 이 탭에서 초안 보존을 다시 시도해 주세요.'
          : '초안을 보존하지 못했습니다. 기존 로컬 그림과 대기열을 유지했습니다. 초안 보존을 다시 시도해 주세요.'
        publish('revoked', message)
      } finally {
        if (snapshotOnly) dropLock()
      }
    }
    async function refresh() {
      if (pendingRelease) return
      if (revocation) return preserveInvalidated(revocation)
      await scopedAuth(uid)
      const state = await readArtworkSync(uid, artworkId)
      if (disposed) return
      showDrafts ||= state?.hasRecoveryDraft === true
      if (state?.serverDeletedVersion) {
        if (!state.failure?.revoked && state.sessionId && state.localVersion !== state.ackLocalVersion) {
          return preserveInvalidated(state)
        }
        return publish('revoked', '서버에서 삭제된 작품입니다. 이 브라우저의 보존본을 읽기 전용으로 표시합니다.')
      }
      if (state?.failure?.revoked) return publish('revoked', RECOVERY_MESSAGE)
      const stored = snapshotOnly ? null : readTabGrant(uid, artworkId)
      proof = stored && await takeLock() ? stored : null
      if (disposed) return
      if (stored && !proof) return publish('occupied')
      if (proof) {
        pendingRelease = readTabRelease(uid, artworkId, proof)
        if (pendingRelease) return publish('unavailable')
      }
      let result
      try {
        if (!snapshotOnly && !proof && await getArtworkKind(uid, artworkId) === 'local') return publish('local')
        result = await callEditSession('getEditSessionStatus', artworkId, { details: true, ...(proof ? { proof } : {}) }, uid)
      } catch (error) {
        if (disposed) return
        if (proof && error.code === 'functions/not-found') return preserveInvalidated(proof)
        if (!isConnectionFailure(error)) throw error
        if (proof && unlock && await canResumeVerifiedEpoch(state, proof)) {
          serverVerified = false
          verifiedEditing = true
          return publish('editing', '서버에 연결되지 않았습니다. 변경 사항을 이 브라우저에 저장합니다.')
        }
        if (status === 'local') return publish('local')
        throw error
      }
      if (disposed) return
      if (result.status === 'held') {
        if (result.localChangesPending) await startSyncEpoch(uid, artworkId, proof)
        serverVerified = true
        verifiedEditing = result.localChangesPending
        publish(result.localChangesPending ? 'editing' : 'held')
        if (!snapshotOnly && !result.localChangesPending) await openForEditing()
        return
      }
      if (proof && result.generation === proof.generation) {
        if (result.sessionRef) {
          return publish('unavailable', '편집 잠금 상태를 확인할 수 없습니다. 이 브라우저의 작업과 편집 증명을 보존했습니다.')
        }
        if (!state || state.localVersion === state.ackLocalVersion) {
          finishRelease()
          publish(result.status)
          if (!snapshotOnly && status === 'available' && !leaving) await openForEditing()
          return
        }
      }
      if (proof || state?.sessionId && state.localVersion !== state.ackLocalVersion
        && (state.generation < result.generation || state.generation === result.generation && result.status === 'available')) {
        return preserveInvalidated(proof ?? state)
      }
      takeover = result.canRecover ? { artworkId, sessionRef: result.sessionRef, generation: result.generation,
        serverVersion: result.serverVersion } : result.blockingPending ? { ...result.blockingPending, serverVersion: 0 } : null
      proof = null
      if (!snapshotOnly && takeover?.artworkId === artworkId && state?.serverVersion + 1 === takeover.serverVersion
        && await takeLock()) {
        try {
          await reconcileArtworkReceipt(uid, takeover, checkRecoveryContext)
        } catch {
          // Keep the existing blocked state. A mismatch is surfaced on explicit recovery.
        }
      }
      dropLock()
      publish(snapshotOnly ? 'snapshot' : result.status)
      if (!snapshotOnly && status === 'available' && !releasedWithoutEditing) await openForEditing()
    }
    function run(task, retainStatus = false) {
      if (disposed || busy || leaving) return
      busy = true
      publish(status)
      running = task().catch(error => {
        if (!proof) dropLock()
        if (error.code === 'functions/already-exists') { publish('occupied'); refreshQueued = true }
        else if (retainStatus) publish(status, error.message || '서버 저장 상태를 확인하지 못했습니다.')
        else publish('unavailable', '편집 권한을 확인하지 못해 읽기 전용입니다. 연결을 확인한 뒤 다시 시도해 주세요.')
        return { error }
      }).finally(() => {
        busy = false
        if (disposed) return
        setView(current => ({ ...current, busy: false }))
        if (refreshQueued && !leaving) { refreshQueued = false; run(refresh) }
      })
      return running
    }
    function requestRefresh() {
      if (leaving || pendingRelease) return
      if (status === 'revoked' && !revocation) return
      if (busy) refreshQueued = true
      else run(refresh)
    }
    function finishRelease() {
      pendingRelease = null
      storeTabGrant(uid, artworkId, null)
      proof = null
      verifiedEditing = false
      serverVerified = false
      dropLock()
      publish('available')
    }
    function checkRecoveryContext() {
      if (disposed || !unlock) throw new Error('현재 탭에서 로컬 작업을 확인할 수 없습니다.')
    }
    async function saveAndRelease() {
      if (!serverVerified) {
        await refresh()
        if (status !== 'editing' || !proof || !serverVerified) return
      }
      const current = proof
      await syncArtwork(uid, artworkId, current)
      const confirmation = await getSyncConfirmation(uid, artworkId, current)
      await callEditSession('releaseEditSession', artworkId, { proof: current, confirmation }, uid)
      finishRelease()
    }
    async function confirmNavigationRelease() {
      const input = pendingRelease
      try {
        const response = await callEditSession('releaseEditSession', artworkId, input, uid)
        if (response.status !== 'released') throw new Error('편집 잠금 반납을 확인하지 못했습니다.')
      } catch (error) {
        const result = await callEditSession('getEditSessionStatus', artworkId, { proof: input.proof, details: true }, uid)
        const previousSessionEnded = result.generation > input.proof.generation
          || !result.sessionRef && result.generation === input.proof.generation
        if (!previousSessionEnded) {
          // A definitive rejection with the original lock still held allows further editing.
          if (result.status === 'held' && !isConnectionFailure(error)) {
            pendingRelease = null
            storeTabRelease(uid, artworkId, null)
            if (status === 'unavailable') await refresh()
          }
          throw error
        }
      }
      finishRelease()
    }
    async function releaseUnusedSession() {
      await callEditSession('releaseEditSession', artworkId, { proof }, uid)
      finishRelease()
    }
    async function finishNavigation() {
      leaving = true
      try {
        await running
        if (disposed || snapshotOnly) return
        pendingLocalPublication ||= status === 'local' && Boolean(await readPendingArtworkSave(uid, artworkId))
        if (!navigator.onLine && (proof || pendingLocalPublication)) {
          throw new Error('인터넷이 연결되면 작품 목록 이동을 다시 시도해 주세요.')
        }
        if (pendingRelease) {
          await confirmNavigationRelease()
          return
        }
        if (pendingLocalPublication && !verifiedEditing) {
          if (status === 'local') await registerForEditing()
          if (status === 'unavailable' || status === 'occupied') await refresh()
          if (status === 'available' || status === 'held') await openForEditing()
        }
        if (proof && !serverVerified && verifiedEditing) await refresh()
        if (!proof && !pendingLocalPublication) return
        const unused = status === 'held' || status === 'unavailable' && !verifiedEditing
        if (!proof || !unused && (status !== 'editing' || !serverVerified)) {
          throw new Error('서버 편집 권한을 확인하지 못했습니다.')
        }
        if (status === 'editing') {
          const unchangedServerVersion = await discardUnpreparedSessionSave(uid, artworkId, proof)
          if (unchangedServerVersion === null) {
            const state = await readArtworkSync(uid, artworkId)
            if (isOversizeFailure(state?.failure)) await retryOversizeArtwork(uid, artworkId, proof)
            await syncArtwork(uid, artworkId, proof)
          }
          const confirmation = await getSyncConfirmation(uid, artworkId, proof).catch(error => {
            if (unchangedServerVersion === null || error.code !== 'sync/conflict') throw error
          })
          pendingRelease = { proof, ...(confirmation && { confirmation }),
            ...(unchangedServerVersion !== null && { unchangedServerVersion }) }
        } else {
          const state = await readArtworkSync(uid, artworkId)
          if (state && state.localVersion !== state.ackLocalVersion) throw new Error('서버에 저장할 그림이 남아 있습니다.')
          pendingRelease = { proof }
        }
        storeTabRelease(uid, artworkId, pendingRelease)
        await confirmNavigationRelease()
      } catch (error) {
        if (pendingRelease) publish('unavailable')
        throw error
      } finally {
        leaving = false
        if (refreshQueued && proof && !pendingRelease) {
          refreshQueued = false
          run(refresh)
        }
      }
    }
    async function acquire() {
      if (status !== 'available') return
      if (!navigator.locks) return publish('unavailable')
      if (!await takeLock()) return publish('occupied')
      const acquired = await callEditSession('acquireEditSession', artworkId, { deviceId: getDeviceId() }, uid)
      if (disposed) {
        await callEditSession('releaseEditSession', artworkId, { proof: acquired }, uid)
        return
      }
      proof = acquired
      storeTabGrant(uid, artworkId, proof)
      publish('held')
    }
    async function begin() {
      if (disposed || status !== 'held' || !proof) return
      const baseline = await syncBaseline(uid, artworkId)
      checkSyncEpoch(baseline, proof)
      const expected = baseline ? { expectedServerVersion: baseline.serverVersion } : {}
      await callEditSession('beginEditSessionChanges', artworkId, { proof, ...expected }, uid)
      await startSyncEpoch(uid, artworkId, proof)
      verifiedEditing = true
      serverVerified = true
      publish('editing')
    }
    async function openForEditing() {
      await acquire()
      await begin()
    }
    async function registerForEditing() {
      await registerServerArtwork(uid, artworkId)
      if (!disposed) await withCanvasSaved(() => publish('available'))
    }
    async function savePendingRevision() {
      while (busy && !disposed && !leaving) await running
      if (disposed || leaving || snapshotOnly || !navigator.onLine) return
      return run(async () => {
        if (!await readPendingArtworkSave(uid, artworkId)) return
        if (status === 'local') await registerForEditing()
        if (disposed) return
        if (status === 'unavailable' || status === 'occupied' || status === 'editing' && !serverVerified) await refresh()
        if (status === 'available' || status === 'held') await openForEditing()
        if (disposed || status !== 'editing' || !proof || !serverVerified) return
        const state = await readArtworkSync(uid, artworkId)
        if (!state || state.serverDeletedVersion || state.localVersion === state.ackLocalVersion) return
        if (isOversizeFailure(state.failure)) await retryOversizeArtwork(uid, artworkId, proof)
        else if (state.failure?.terminal) return
        await syncArtwork(uid, artworkId, proof, { singleRevision: true })
        return true
      }, true)
    }
    actions.current = {
      startAutosync: () => observeArtworkAutosync(uid, artworkId, savePendingRevision),
      refresh: requestRefresh,
      recover: selection => run(async () => {
        if (snapshotOnly || status !== 'occupied' || !takeover || selection !== takeover) return
        const otherArtwork = selection.artworkId !== artworkId
        const releaseLock = otherArtwork ? await claimArtworkTab(uid, selection.artworkId) : await takeLock() && dropLock
        if (!releaseLock) throw new Error('이 작품의 다른 탭을 닫은 다음 다시 시도해 주세요.')
        let acquired
        let installed = false
        try {
          if (!otherArtwork) {
            const receipt = await reconcileArtworkReceipt(uid, selection, checkRecoveryContext)
            if (receipt) {
              checkRecoveryContext()
              releasedWithoutEditing = true
              await recoverAndReleaseSettledSession(uid, selection, getDeviceId(), receipt)
              takeover = null
              publish('available')
              return
            }
          }
          const saved = await protectRecoveryWork(uid, selection.artworkId, selection)
          const pending = selection.serverVersion === 0
          const releasePending = pending && (otherArtwork || !saved.canPublishPending)
          const remote = !pending && !saved.aligned
            ? await loadServerArtworkSnapshot(uid, artworkId, AbortSignal.timeout(60000)) : null
          if (remote && remote.serverVersion !== selection.serverVersion) {
            refreshQueued = true
            throw new Error('서버 그림이 변경되었습니다. 복구 권한을 다시 확인해 주세요.')
          }
          if (disposed) return
          const result = await callEditSession('forceRecoverEditSession', selection.artworkId, {
            sessionRef: selection.sessionRef, generation: selection.generation, expectedServerVersion: selection.serverVersion,
            confirmed: true, deviceId: getDeviceId(), releasePending,
          }, uid)
          if (releasePending) {
            if (otherArtwork) await refresh()
            else {
              takeover = null
              showDrafts = Boolean(saved.draft)
              publish('revoked', '미완료 세션을 반납했습니다. 로컬 초안에서 그림을 복제할 수 있습니다.')
            }
            return
          }
          acquired = result
          await finishLocalRecovery(uid, artworkId, saved, remote)
          if (disposed) return
          proof = acquired
          storeTabGrant(uid, artworkId, proof)
          installed = true
          showDrafts = Boolean(remote && saved.draft)
          if (remote) canvasEpoch++
          publish('held')
          await begin()
        } catch (error) {
          if (error.code === 'functions/failed-precondition') refreshQueued = true
          throw error
        } finally {
          if (!installed) {
            try {
              if (acquired) await callEditSession('releaseEditSession', artworkId, { proof: acquired }, uid)
            } finally { releaseLock() }
          }
        }
      }, true),
      register: () => run(async () => {
        if (status !== 'local') return
        await withCanvasSaved(registerForEditing)
      }, true),
      acquire: () => run(acquire),
      begin: () => run(begin, true),
      release: () => run(async () => {
        if (status !== 'held' || !proof) return
        await releaseUnusedSession()
      }),
      finish: () => run(async () => {
        if (status !== 'editing' || !proof) return
        await withCanvasSaved(saveAndRelease)
      }, true),
    }
    const rejected = ({ detail }) => {
      if (detail?.uid !== uid || detail?.artworkId !== artworkId) return
      if (detail.confirmed && proof?.generation === detail.generation) {
        revocation = proof
        access.setSyncing(false)
      }
      if (leaving) {
        refreshQueued = true
        return
      }
      requestRefresh()
    }
    window.addEventListener('online', requestRefresh)
    window.addEventListener('focus', requestRefresh)
    window.addEventListener(EDIT_SESSION_INVALIDATED, rejected)
    run(refresh)
    return () => {
      disposed = true
      access.close()
      dropLock()
      window.removeEventListener('online', requestRefresh)
      window.removeEventListener('focus', requestRefresh)
      window.removeEventListener(EDIT_SESSION_INVALIDATED, rejected)
    }
  }, [uid, artworkId, snapshotOnly])

  return {
    ...view, writable: !snapshotOnly && (view.status === 'local' || view.status === 'editing'),
    saveAutomatically,
    refresh: () => actions.current?.refresh(),
    recover: selection => actions.current?.recover(selection),
    register: () => actions.current?.register(),
    acquire: () => actions.current?.acquire(),
    begin: () => actions.current?.begin(),
    release: () => actions.current?.release(),
    finish: () => actions.current?.finish(),
  }
}
