// Vercel serverless function: send a "a seat opened up" push notification
// to the first person waiting in a Crazy Eights table's join queue.
// Called fire-and-forget by the driving host's client right after it writes
// a queueHold for that person. The Firebase service account JSON lives in
// the FIREBASE_SERVICE_ACCOUNT environment variable (set in the Vercel
// dashboard). It is never committed to the repo, and the key value never
// appears in logs or responses.
//
// Queue shape: crazyEightsRooms/{code}/queue/{uid} = {name, ts} (first in line = lowest
// ts, uid tiebreak). Hold shape: crazyEightsRooms/{code}/queueHold = {uid, seat, until}.
// Tokens shape: pushTokens/{uid}/{pushKey} = {token, at}.
// All responses are HTTP 200 JSON so the client never retries.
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

// Count human seats currently held. players node: crazyEightsRooms/{code}/players/{seat}
// = {uid, name, ...}; be tolerant of a uid-keyed map too.
function playersCount(roomData) {
  const players = roomData.players || {};
  return Object.keys(players).length;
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
    const uid = body.uid;
    if (!room || !uid) return res.status(200).json({ sent: 0, reason: 'bad-request' });

    const db = getApp().database();
    const roomSnap = await db.ref('crazyEightsRooms/' + room).get();
    if (!roomSnap.exists()) return res.status(200).json({ sent: 0, reason: 'no-room' });
    const roomData = roomSnap.val();
    if (!roomData.meta) return res.status(200).json({ sent: 0, reason: 'no-room' });

    // The person being notified must actually be first in the queue.
    const queue = roomData.queue || {};
    const entries = Object.keys(queue)
      .map((k) => ({ uid: k, ts: (queue[k] && queue[k].ts) || 0 }))
      .sort((a, b) => (a.ts - b.ts) || (a.uid < b.uid ? -1 : a.uid > b.uid ? 1 : 0));
    if (!entries.length || entries[0].uid !== uid) {
      return res.status(200).json({ sent: 0, reason: 'not-first' });
    }

    // And a seat must genuinely be open/held for them: either the hold names
    // them and is still live, or a seat is actually free.
    const hold = roomData.queueHold || null;
    const tableSize = Number(roomData.meta.count) || 0;
    const heldSeatFree = hold && hold.seat != null &&
      !(roomData.players && roomData.players[String(hold.seat)]);
    const holdLive = hold && hold.uid === uid && Number(hold.until) > Date.now();
    const seatOpen = tableSize > 0 && playersCount(roomData) < tableSize && heldSeatFree;
    if (!holdLive && !seatOpen) {
      return res.status(200).json({ sent: 0, reason: 'no-seat' });
    }

    const code = roomData.meta.code || room;
    const url = 'https://crazy-eights-five.vercel.app?room=' + code;

    // Collect this person's tokens; sendPush dedupes and prunes dead ones.
    const tokSnap = await db.ref('pushTokens/' + uid).get();
    const pairs = tokSnap.exists() ? tokenPairs(uid, tokSnap.val()) : [];
    if (!pairs.length) return res.status(200).json({ sent: 0, failed: 0, pruned: 0, tokens: 0, reason: 'no-tokens' });
    const out = await sendPush(db, pairs, {
      // Data-only on purpose: a notification payload is auto-displayed by
      // FCM in the background AND shown again by firebase-messaging-sw.js,
      // which buzzed players twice for one event. Title/body ride in data;
      // the service worker shows the single notification.
      data: { title: 'A seat opened at your table', body: 'Tap to take your seat.', room: code, url, type: 'queue', tag: 'crazy-eights-queue' },
    });
    return res.status(200).json(out);
  } catch (e) {
    return errJson(res, 'queue-notify', e);
  }
};
