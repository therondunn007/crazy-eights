// Vercel serverless function: send a "the host started the game" push
// notification to the other players seated at a Crazy Eights table.
// Called by the host's client right after they start the game from the
// lobby (mpHostStart). Mirrors api/notify.js (join notifications) and
// api/queue-notify.js (seat-open notifications).
// The Firebase service account JSON lives in the FIREBASE_SERVICE_ACCOUNT
// environment variable (set in the Vercel dashboard). It is never committed
// to the repo, and the key value never appears in logs or responses.
const admin = require('firebase-admin');

let app = null;
function getApp() {
  if (app) return app;
  const sa = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT || '{}');
  app = admin.initializeApp({
    credential: admin.credential.cert(sa),
    databaseURL: 'https://spades-multiplayer-65d6c-default-rtdb.firebaseio.com',
  });
  return app;
}

// players node shape: crazyEightsRooms/{code}/players/{seat} = {uid, name, ...}
// Be tolerant: also accept a uid-keyed map.
function seatedUids(roomData) {
  const players = roomData.players || {};
  const uids = [];
  for (const key of Object.keys(players)) {
    const p = players[key];
    if (p && typeof p === 'object' && typeof p.uid === 'string') uids.push(p.uid);
    else if (p && typeof p === 'object' && typeof p.name === 'string') uids.push(key);
    else if (typeof p === 'string') uids.push(p);
  }
  return uids;
}


// Collect {uid,key,token} pairs, dedupe by token (the same phone can
// appear under several uids/keys in the shared pushTokens node), send
// once per token, and prune every entry FCM says is dead.
async function sendPush(db, pairs, message) {
  const byToken = new Map();
  for (const p of pairs) {
    if (!byToken.has(p.token)) byToken.set(p.token, []);
    byToken.get(p.token).push(p);
  }
  const tokens = [...byToken.keys()];
  if (!tokens.length) return { sent: 0, failed: 0, pruned: 0, tokens: 0 };
  const result = await admin.messaging().sendEachForMulticast({ tokens, ...message });
  let pruned = 0;
  const jobs = [];
  (result.responses || []).forEach((r, i) => {
    if (!r.success && r.error && (r.error.code === 'messaging/registration-token-not-registered' ||
        r.error.code === 'messaging/invalid-registration-token')) {
      for (const p of byToken.get(tokens[i])) {
        if (p.key) { pruned++; jobs.push(db.ref('pushTokens/' + p.uid + '/' + p.key).remove().catch(() => {})); }
      }
    }
  });
  await Promise.all(jobs);
  return { sent: result.successCount, failed: result.failureCount, pruned, tokens: tokens.length };
}
function tokenPairs(uid, val) {
  const pairs = [];
  if (typeof val === 'string') pairs.push({ uid, key: null, token: val });
  else if (val && typeof val === 'object') {
    for (const k of Object.keys(val)) {
      const t = val[k];
      if (typeof t === 'string') pairs.push({ uid, key: k, token: t });
      else if (t && typeof t.token === 'string') pairs.push({ uid, key: k, token: t.token });
    }
  }
  return pairs;
}
function errJson(res, label, e) {
  const code = (e && e.code) || 'unknown';
  console.error(label + ' error', code, e && e.message ? e.message : e);
  return res.status(500).json({ error: label + ' failed', code });
}

module.exports = async (req, res) => {
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  try {
    const body = req.body || {};
    const room = body.room;
    const hostUid = body.hostUid;
    const hostName = body.hostName;
    if (!room || !hostUid) return res.status(400).json({ error: 'room and hostUid required' });

    const db = getApp().database();
    const roomSnap = await db.ref('crazyEightsRooms/' + room).get();
    if (!roomSnap.exists()) return res.status(404).json({ error: 'no such room' });
    const roomData = roomSnap.val();

    // Only the room's actual host may trigger this, or nobody can spam
    // notifications at strangers by guessing room codes.
    const host = roomData.meta && roomData.meta.hostUid;
    if (host !== hostUid) return res.status(403).json({ error: 'caller is not the host of this table' });

    const code = (roomData.meta && roomData.meta.code) || room;
    const url = 'https://crazy-eights-five.vercel.app?room=' + code;
    const name = String(hostName || 'The host').slice(0, 40);

    const pairs = [];
    for (const uid of seatedUids(roomData)) {
      if (uid === hostUid) continue;
      const tokSnap = await db.ref('pushTokens/' + uid).get();
      if (tokSnap.exists()) pairs.push(...tokenPairs(uid, tokSnap.val()));
    }
    if (!pairs.length) return res.status(200).json({ sent: 0, failed: 0, pruned: 0, tokens: 0, reason: 'no tokens for other players' });
    const out = await sendPush(db, pairs, {
      // Data-only on purpose: a notification payload is auto-displayed by
      // FCM in the background AND shown again by firebase-messaging-sw.js,
      // which buzzed players twice for one event. Title/body ride in data;
      // the service worker shows the single notification.
      data: { title: name + ' started the game', body: 'Tap to jump in.', room: code, url: url, type: 'start', hostName: name, tag: 'crazy-eights-game-start' },
    });
    return res.status(200).json(out);
  } catch (e) {
    return errJson(res, 'game-start', e);
  }
};
