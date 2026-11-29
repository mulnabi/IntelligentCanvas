const { createHash, randomBytes, randomUUID, timingSafeEqual } = require('node:crypto')
const { FieldValue } = require('firebase-admin/firestore')
const { HttpsError } = require('firebase-functions/v2/https')
const { assertAdminAvailable } = require('../repositories/firebaseAdmin')
const { withArtworkSession } = require('../repositories/editSessionRepository')

const id = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value)
const digest = secret => createHash('sha256').update(secret).digest()
const validProof = value => value && id(value.sessionId) && id(value.deviceId)
  && Number.isSafeInteger(value.generation) && value.generation > 0
  && typeof value.token === 'string' && /^[a-zA-Z0-9_-]{43}$/.test(value.token)
  && Object.keys(value).length === 4

function holdsSession(session, proof) {
  return session?.status === 'active' && proof && session.sessionId === proof.sessionId
    && session.deviceId === proof.deviceId && session.generation === proof.generation
    && /^[a-f0-9]{64}$/.test(session.tokenHash)
    && timingSafeEqual(Buffer.from(session.tokenHash, 'hex'), digest(proof.token))
}

function callable(fields, operation) {
  return async request => {
    const uid = request.auth?.uid
    if (!uid) throw new HttpsError('unauthenticated', '로그인이 필요합니다.')
    assertAdminAvailable()
    const data = request.data
    if (!data || Array.isArray(data) || typeof data !== 'object' || !id(data.artworkId)
      || Object.keys(data).some(key => key !== 'artworkId' && !fields.includes(key))
      || (fields.includes('deviceId') && !id(data.deviceId))
      || (data.proof !== undefined && !validProof(data.proof))) {
      throw new HttpsError('invalid-argument', '작품 또는 세션 정보가 올바르지 않습니다.')
    }
    const result = await operation(uid, data)
    if (result === null) throw new HttpsError('not-found', '편집할 수 있는 서버 작품을 찾지 못했습니다.')
    return result
  }
}

function issueSession(deviceId, operation) {
  // 트랜잭션이 재실행되어도 이 호출의 자격 증명은 동일하다.
  const token = randomBytes(32).toString('base64url')
  const sessionId = randomUUID()
  return operation((session, set) => {
    const generation = (session?.generation ?? 0) + 1
    if (!Number.isSafeInteger(generation) || generation < 1) throw new HttpsError('failed-precondition', '세션 세대를 확인하지 못했습니다.')
    const time = FieldValue.serverTimestamp()
    set({ sessionId, deviceId, generation, status: 'active', tokenHash: digest(token).toString('hex'),
      localChangesPending: false, acquiredAt: time, updatedAt: time })
    return { sessionId, deviceId, generation, token }
  })
}

const acquireEditSession = callable(['deviceId'], (uid, { artworkId, deviceId }) => {
  return issueSession(deviceId, issue => withArtworkSession(uid, artworkId, (session, _, { accountOccupied, setSessionLocks }) => {
    if (accountOccupied || (session && session.status !== 'released')) {
      throw new HttpsError('already-exists', '다른 세션에서 편집 중입니다.')
    }
    return issue(session, setSessionLocks)
  }))
})

const sessionRef = session => digest(session.sessionId).toString('hex')
const pendingLockDetails = ({ artworkId, generation, sessionId }) => ({ artworkId, generation, sessionRef: sessionRef({ sessionId }) })
const recoverableArtwork = data => data.publication === 'ready'
  || (data.publication === 'pending' && data.serverVersion === 0 && !(data.layerManifest?.length))
const getEditSessionStatus = callable(['proof', 'details'], (uid, { artworkId, proof, details }) =>
  withArtworkSession(uid, artworkId, async (session, _, { data, accountOccupied, ownsAccountLock, canRecover, readBlockingPending }) => {
    const active = session?.status === 'active'
    const held = ownsAccountLock && holdsSession(session, proof)
    const response = held ? { status: 'held', localChangesPending: session.localChangesPending === true }
      : { status: active || accountOccupied ? 'occupied' : 'available' }
    if (details !== true) return response
    const blocker = !active && accountOccupied ? await readBlockingPending() : null
    return { ...response, ...(held ? { openRequestId: session.openRequestId ?? null } : {}), serverVersion: data.serverVersion ?? null,
      generation: session?.generation ?? 0, sessionRef: active ? sessionRef(session) : null,
      canRecover: canRecover && !held && recoverableArtwork(data),
      ...(blocker ? { blockingPending: pendingLockDetails(blocker) } : {}) }
  }))

const forceRecoverEditSession = callable(
  ['deviceId', 'confirmed', 'sessionRef', 'generation', 'expectedServerVersion', 'releasePending', 'settledReceipt'],
  (uid, input) => {
  const { settledReceipt } = input
  if (input.confirmed !== true || typeof input.sessionRef !== 'string' || !/^[a-f0-9]{64}$/.test(input.sessionRef)
    || !Number.isSafeInteger(input.generation) || input.generation < 1
    || (input.expectedServerVersion !== undefined && (!Number.isSafeInteger(input.expectedServerVersion) || input.expectedServerVersion < 0))
    || (input.releasePending !== undefined && typeof input.releasePending !== 'boolean')
    || (settledReceipt !== undefined && (!settledReceipt || input.releasePending
      || !id(settledReceipt.requestId) || !Number.isSafeInteger(settledReceipt.localVersion) || settledReceipt.localVersion < 1
      || !Number.isSafeInteger(settledReceipt.serverVersion) || settledReceipt.serverVersion < 1
      || settledReceipt.serverVersion !== input.expectedServerVersion || Object.keys(settledReceipt).length !== 3))) {
    throw new HttpsError('invalid-argument', '현재 편집 세션의 강제 복구를 확인해 주세요.')
  }
  return issueSession(input.deviceId, issue => withArtworkSession(uid, input.artworkId, async (session, _, context) => {
    const { tx, artwork, data, canRecover, accountOccupied, setSessionLocks, releaseSessionLocks } = context
    const changed = () => new HttpsError('failed-precondition', '편집 세션이 바뀌었습니다. 상태를 확인한 뒤 다시 선택해 주세요.')
    const recoveryRef = artwork.collection('sessionRecoveries').doc(String(input.generation + 1))
    const matches = result => result?.requestId === settledReceipt.requestId
      && result.localVersion === settledReceipt.localVersion && result.serverVersion === settledReceipt.serverVersion
    if (settledReceipt && session?.status === 'released' && !accountOccupied && session.generation === input.generation + 1
      && data.serverVersion === input.expectedServerVersion) {
      const previous = (await tx.get(recoveryRef)).data()
      if (previous?.previousSessionRef === input.sessionRef && matches(previous.settledReceipt)) {
        return { status: 'released', generation: session.generation }
      }
    }
    if (!canRecover || !recoverableArtwork(data) || (data.publication === 'pending' && session.lastCommit)
      || (input.expectedServerVersion !== undefined && data.serverVersion !== input.expectedServerVersion)
      || (input.releasePending && data.publication !== 'pending')
      || session.generation !== input.generation || sessionRef(session) !== input.sessionRef) {
      throw changed()
    }
    if (settledReceipt) {
      if (data.publication !== 'ready' || session.openRequestId || !matches(session.lastCommit)) throw changed()
      const receipt = (await tx.get(artwork.collection('saveReceipts').doc(settledReceipt.requestId))).data()
      if (receipt?.status !== 'committed' || receipt.sessionId !== session.sessionId || !matches(receipt.result)) throw changed()
    }
    if (session.openRequestId) {
      const ref = artwork.collection('saveReceipts').doc(session.openRequestId)
      const receipt = (await tx.get(ref)).data()
      if (receipt?.status !== 'prepared' || receipt.sessionId !== session.sessionId
        || receipt.expectedServerVersion !== data.serverVersion) {
        throw new HttpsError('failed-precondition', '이전 저장 요청 상태를 확인하지 못했습니다.')
      }
      tx.update(ref, { status: 'abandoned', abandonedAt: FieldValue.serverTimestamp() })
    }
    const proof = issue(session, next => {
      if (!input.releasePending && !settledReceipt) return setSessionLocks(next)
      const { tokenHash: _tokenHash, ...released } = next
      releaseSessionLocks({ ...released, status: 'released' })
    })
    tx.create(recoveryRef, {
      previousSessionRef: input.sessionRef, previousGeneration: session.generation,
      generation: proof.generation, createdAt: FieldValue.serverTimestamp(),
      ...(settledReceipt && { settledReceipt }),
    })
    return input.releasePending || settledReceipt ? { status: 'released', generation: proof.generation } : proof
  }))
})

function holderOperation(operation, fields = []) {
  return callable(['proof', ...fields], (uid, { artworkId, proof, ...input }) =>
    withArtworkSession(uid, artworkId, (session, set, context) => {
      if (!context.ownsAccountLock || !holdsSession(session, proof)) {
        throw new HttpsError('permission-denied', '현재 편집 세션을 확인할 수 없습니다.')
      }
      return operation(session, set, context, input)
    }))
}

const beginEditSessionChanges = holderOperation((session, set, { data }, { expectedServerVersion }) => {
  if (data.publication && data.serverVersion !== expectedServerVersion) {
    throw new HttpsError('failed-precondition', '최신 서버 작품을 내려받은 뒤 수정해 주세요.')
  }
  if (!session.localChangesPending) set({ ...session, localChangesPending: true, updatedAt: FieldValue.serverTimestamp() })
  return { localChangesPending: true }
}, ['expectedServerVersion'])

const releaseEditSession = holderOperation((session, _, { data, releaseSessionLocks }, { confirmation, unchangedServerVersion }) => {
  if (session.localChangesPending !== false) {
    const last = session.lastCommit
    const confirmed = last && confirmation && confirmation.requestId === last.requestId
      && confirmation.localVersion === last.localVersion && confirmation.serverVersion === last.serverVersion
      && data.serverVersion === last.serverVersion
    const unchanged = !last && Number.isSafeInteger(unchangedServerVersion) && unchangedServerVersion === data.serverVersion
    if (session.openRequestId || (!confirmed && !unchanged)) {
      throw new HttpsError('failed-precondition', '서버 동기화 확인 전에는 편집 세션을 반납할 수 없습니다.')
    }
  }
  const { tokenHash: _tokenHash, ...released } = session
  releaseSessionLocks({ ...released, status: 'released', localChangesPending: false, updatedAt: FieldValue.serverTimestamp() })
  return { status: 'released' }
}, ['confirmation', 'unchangedServerVersion'])

module.exports = { acquireEditSession, getEditSessionStatus, beginEditSessionChanges, releaseEditSession, forceRecoverEditSession }
Object.defineProperties(module.exports, {
  requireCallable: { value: callable }, holdsSession: { value: holdsSession }, validProof: { value: validProof },
  pendingLockDetails: { value: pendingLockDetails },
})
