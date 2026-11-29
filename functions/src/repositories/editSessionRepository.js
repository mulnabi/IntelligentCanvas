const { getAdminFirestore } = require('./firebaseAdmin')

const lockOwner = (artworkId, { sessionId, generation, deviceId }) => ({
  status: 'active', artworkId, sessionId, generation, deviceId,
})

async function readPendingLock(tx, artworks, uid, control) {
  if (control?.status !== 'active') return null
  const artwork = artworks.doc(control.artworkId)
  const [snapshot, sessionSnapshot] = await tx.getAll(artwork, artwork.collection('editSession').doc('current'))
  const data = snapshot.data()
  const session = sessionSnapshot.data()
  if (data?.ownerUid !== uid || data.state === 'deleted' || data.publication !== 'pending'
    || data.serverVersion !== 0 || data.layerManifest?.length
    || session?.status !== 'active' || session.lastCommit || session.sessionId !== control.sessionId
    || session.generation !== control.generation || session.deviceId !== control.deviceId) return null
  return control
}

function readAccountPendingLock(uid) {
  const db = getAdminFirestore()
  const user = db.collection('users').doc(uid)
  return db.runTransaction(async tx => {
    const control = (await tx.get(user.collection('editControl').doc('current'))).data()
    return readPendingLock(tx, user.collection('artworks'), uid, control)
  }, { readOnly: true })
}

async function readLegacyLocks(tx, artworks, artwork, session) {
  // Before the first account lock, existing sessions may belong to another artwork.
  const candidates = (await tx.get(artworks.select('ownerUid', 'state'))).docs.filter(doc =>
    doc.id !== artwork.id && doc.get('ownerUid') === artwork.get('ownerUid') && doc.get('state') !== 'deleted')
  const snapshots = candidates.length ? await tx.getAll(...candidates.map(doc =>
    doc.ref.collection('editSession').doc('current'))) : []
  const locks = snapshots.filter(doc => doc.get('status') === 'active').map(doc =>
    lockOwner(doc.ref.parent.parent.id, doc.data()))
  if (session?.status === 'active') locks.push(lockOwner(artwork.id, session))
  return locks
}

function withArtworkSession(uid, artworkId, operation) {
  const db = getAdminFirestore()
  const user = db.collection('users').doc(uid)
  const artworks = user.collection('artworks')
  const artwork = artworks.doc(artworkId)
  const session = artwork.collection('editSession').doc('current')
  const controlRef = user.collection('editControl').doc('current')
  return db.runTransaction(async tx => {
    const controlSnapshot = await tx.get(controlRef)
    const [artworkSnapshot, sessionSnapshot] = await tx.getAll(artwork, session)
    if (!artworkSnapshot.exists || artworkSnapshot.get('ownerUid') !== uid
      || artworkSnapshot.get('state') === 'deleted') return null
    const current = sessionSnapshot.data()
    const legacy = controlSnapshot.exists ? [] : await readLegacyLocks(tx, artworks, artworkSnapshot, current)
    const [legacyOwner] = legacy
    // Multiple pre-existing holders may finish saving and release. Do not issue new proofs until they drain.
    const legacyConflict = legacy.length > 1
    const control = controlSnapshot.data() ?? (legacyConflict ? undefined : legacyOwner)
    const accountOccupied = legacyConflict || Boolean(control && control.status !== 'released')
    const ownsAccountLock = current?.status === 'active' && (legacyConflict || (
      control?.status === 'active' && control.artworkId === artworkId && control.sessionId === current.sessionId
      && control.generation === current.generation && control.deviceId === current.deviceId))
    let nextControl = !controlSnapshot.exists && !legacyConflict ? legacyOwner : undefined
    const set = data => tx.set(session, data)
    const result = await operation(current, set, {
      tx, artwork, data: artworkSnapshot.data(), session, accountOccupied, ownsAccountLock,
      canRecover: ownsAccountLock && !legacyConflict,
      readBlockingPending() {
        return control?.artworkId === artworkId ? null : readPendingLock(tx, artworks, uid, control)
      },
      setSessionLocks(data) {
        set(data)
        nextControl = lockOwner(artworkId, data)
      },
      releaseSessionLocks(data) {
        set(data)
        if (!legacyConflict) nextControl = { status: 'released' }
        else if (legacy.length === 2) nextControl = legacy.find(lock => lock.artworkId !== artworkId)
      },
    })
    // Keep a released marker so modern accounts need no further legacy scans.
    if (nextControl) tx.set(controlRef, nextControl)
    return result
  })
}

module.exports = { readAccountPendingLock, withArtworkSession }
