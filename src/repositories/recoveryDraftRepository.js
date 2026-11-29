import { localDb } from '../db/localDb'
import { rememberNewLocalArtwork } from '../services/editSessionService'
import { assertUser, MAX_ARTWORK_TITLE_LENGTH, readArtwork, scopedAuth } from './artworkRepository'
import { installServerArtwork } from './artworkSyncRepository'

export const RECOVERY_MESSAGE = '이전 편집 세션이 무효화되었습니다. 이 브라우저의 원본은 보존되며 서버로 보내지 않습니다.'

const restoreError = () => new Error('복구 중 로컬 작업이 바뀌었습니다. 다시 확인해 주세요.')

export async function findPendingLocalWork(uid, artworkId) {
  const auth = await scopedAuth(uid)
  const key = [uid, artworkId]
  const { artworks, syncQueue, layerContents, canvasContents } = localDb
  return localDb.transaction('r', [artworks, syncQueue, layerContents, canvasContents], async () => {
    const [artwork, queued, layers, legacyPng] = await Promise.all([
      artworks.get(key), syncQueue.get(key), layerContents.where('[uid+artworkId]').equals(key).count(), canvasContents.get(key),
    ])
    assertUser(auth, uid)
    if (artwork?.state === 'active' && !artwork.serverDeletedVersion) return 'artwork'
    return queued || layers || legacyPng ? 'unavailable' : null
  })
}

async function snapshotDraft(uid, artworkId, artwork, state, queued, draftId, reason) {
  const { layers, layerContents } = localDb
  const layersSnapshot = await layers.where('[uid+artworkId]').equals([uid, artworkId]).sortBy('sortOrder')
  const originals = await layerContents.bulkGet(layersSnapshot.map(({ layerId }) => [uid, artworkId, layerId]))
  return { draftId, uid, artworkId, previousSessionId: state?.sessionId ?? null, previousGeneration: state?.generation ?? 0,
    createdAt: Date.now(), reason, localVersion: state?.localVersion ?? 0, pendingRequestIds: queued?.requestId ? [queued.requestId] : [],
    artworkMetadataSnapshot: artwork, layersSnapshot, layerContentsSnapshot: originals.filter(Boolean),
    failedJob: queued ?? null, status: 'preserved' }
}

export async function protectRecoveryWork(uid, artworkId, selection) {
  const auth = await scopedAuth(uid)
  const key = [uid, artworkId]
  const { artworks, artworkSync, syncQueue, layers, layerContents, recoveryDrafts } = localDb
  const saved = await localDb.transaction('rw', [artworks, artworkSync, syncQueue, layers, layerContents, recoveryDrafts], async () => {
    const [artwork, state, queued] = await Promise.all([artworks.get(key), artworkSync.get(key), syncQueue.get(key)])
    if (state?.serverDeletedVersion || artwork && artwork.state !== 'active') throw restoreError()
    const dirty = Boolean(queued || !state || state.failure?.revoked || state.localVersion !== state.ackLocalVersion)
    let draft
    if (artwork && dirty) {
      const draftId = JSON.stringify([...key, 'session_recovery', selection.sessionRef, state?.localVersion ?? 0, queued?.requestId ?? null])
      draft = await snapshotDraft(uid, artworkId, artwork, state, queued, draftId, 'session_recovery')
      await recoveryDrafts.put(draft)
    }
    assertUser(auth, uid)
    return { state, queued, draft, dirty }
  })
  const { state, queued, draft, dirty } = saved
  let matchingEpoch = false
  if (state?.sessionId && state.verifiedProof && state.generation === selection.generation) {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(state.sessionId))
    const ref = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')
    matchingEpoch = ref === selection.sessionRef && (!queued?.requestId || (queued.sessionId === state.sessionId
      && queued.generation === state.generation && queued.expectedServerVersion === state.serverVersion))
  }
  const aligned = state?.serverVersion === selection.serverVersion && (!dirty || matchingEpoch)
  return { ...saved, aligned, canPublishPending: Boolean(aligned && draft?.layersSnapshot.length) }
}

export async function finishLocalRecovery(uid, artworkId, saved, remote) {
  const auth = await scopedAuth(uid)
  const key = [uid, artworkId]
  const { artworks, artworkSync, syncQueue, layers, layerContents, recoveryDrafts } = localDb
  await localDb.transaction('rw', [artworks, artworkSync, syncQueue, layers, layerContents, recoveryDrafts], async () => {
    const [state, queued] = await Promise.all([artworkSync.get(key), syncQueue.get(key)])
    if (state?.serverDeletedVersion || state?.localVersion !== saved.state?.localVersion
      || state?.ackLocalVersion !== saved.state?.ackLocalVersion || state?.serverVersion !== saved.state?.serverVersion
      || state?.sessionId !== saved.state?.sessionId || state?.generation !== saved.state?.generation
      || Boolean(queued) !== Boolean(saved.queued) || queued?.state !== saved.queued?.state
      || queued?.requestId !== saved.queued?.requestId) throw restoreError()
    if (saved.draft && !await recoveryDrafts.get(saved.draft.draftId)) throw restoreError()
    assertUser(auth, uid)
    if (remote) {
      const { title, width, height, backgroundColor } = remote.artwork
      const model = { artworkId, title, widthPx: width, heightPx: height, backgroundColor,
        serverVersion: remote.serverVersion, layers: remote.layers, createdAt: remote.createdAt, updatedAt: remote.updatedAt }
      await installServerArtwork(uid, model, new Map(remote.contents.map(row => [row.layerId, row.pngBlob])),
        () => assertUser(auth, uid), true)
      if (saved.draft || state?.hasRecoveryDraft) await artworkSync.update(key, { hasRecoveryDraft: true })
    } else {
      if (!saved.aligned || !state) throw restoreError()
      // The old frozen request stays in the draft. The new epoch freezes a new request ID.
      await artworkSync.put({ ...state, sessionId: null, generation: null, verifiedProof: null, receipt: null, failure: null })
      await syncQueue.put({ uid, artworkId, state: 'pending' })
    }
    assertUser(auth, uid)
  })
}

export async function preserveRevokedArtwork(uid, artworkId, previous) {
  const auth = await scopedAuth(uid)
  const key = [uid, artworkId]
  const draftId = JSON.stringify([...key, previous.sessionId, previous.generation])
  const { artworks, artworkSync, syncQueue, layers, layerContents, recoveryDrafts } = localDb
  return localDb.transaction('rw', [artworks, artworkSync, syncQueue, layers, layerContents, recoveryDrafts], async () => {
    const artwork = await readArtwork(auth, uid, artworkId)
    const [state, queued, existing] = await Promise.all([
      artworkSync.get(key), syncQueue.get(key), recoveryDrafts.get(draftId),
    ])
    if (!state || state.sessionId !== previous.sessionId || state.generation !== previous.generation) return null
    let draft = existing
    if (!draft && (queued || state.localVersion !== state.ackLocalVersion)) {
      draft = await snapshotDraft(uid, artworkId, artwork, state, queued, draftId, 'session_invalidated')
      await recoveryDrafts.add(draft)
    }
    if (queued && queued.state !== 'quarantined') await syncQueue.update(key, { state: 'quarantined' })
    await artworkSync.update(key, { failure: { revoked: true, terminal: true, message: RECOVERY_MESSAGE },
      ...(draft ? { hasRecoveryDraft: true } : {}) })
    assertUser(auth, uid)
    return draft?.draftId ?? null
  })
}

export async function listRecoveryDrafts(uid, artworkId) {
  const auth = await scopedAuth(uid)
  const drafts = await localDb.recoveryDrafts.where('[uid+artworkId]').equals([uid, artworkId]).toArray()
  assertUser(auth, uid)
  return drafts.sort((a, b) => b.createdAt - a.createdAt).map(({ layerContentsSnapshot: _pngs, ...draft }) => draft)
}

export async function getRecoveryDraft(uid, artworkId, draftId) {
  const auth = await scopedAuth(uid)
  const draft = await localDb.recoveryDrafts.get(draftId)
  assertUser(auth, uid)
  if (draft?.uid !== uid || draft.artworkId !== artworkId) throw new Error('이 계정의 복구 초안을 찾을 수 없습니다.')
  return draft
}

export async function copyRecoveryDraft(uid, artworkId, draftId) {
  const auth = await scopedAuth(uid)
  const { artworkMetadataSnapshot, layersSnapshot, layerContentsSnapshot } = await getRecoveryDraft(uid, artworkId, draftId)
  const copyId = crypto.randomUUID()
  const suffix = ' (복구본)'
  const title = artworkMetadataSnapshot.title.slice(0, MAX_ARTWORK_TITLE_LENGTH - suffix.length).trimEnd() + suffix
  const now = Date.now()
  const scope = { uid, artworkId: copyId }
  await localDb.transaction('rw', localDb.artworks, localDb.layers, localDb.layerContents, async () => {
    assertUser(auth, uid)
    const { serverDeletedVersion: _deletedVersion, ...original } = artworkMetadataSnapshot
    await localDb.artworks.add({ ...original, ...scope, title, titleNormalized: title.normalize('NFKC').toLowerCase(),
      createdAt: now, updatedAt: now, state: 'active', deletedAt: null })
    await localDb.layers.bulkAdd(layersSnapshot.map(layer => ({ ...layer, ...scope })))
    await localDb.layerContents.bulkAdd(layerContentsSnapshot.map(content => ({ ...content, ...scope })))
    assertUser(auth, uid)
  })
  rememberNewLocalArtwork(uid, copyId)
  return copyId
}
