// ============================================================================
// LIVE CLASSES – our own meeting, no third-party video service.
// Video and sound go straight between browsers (WebRTC). This API decides who
// may be in a class and keeps attendance; the browsers exchange their
// connection details through Firestore (liveRooms/*, see firestore.rules).
//
// liveRooms/{meetingId}                 status idle | live | ended, hostId, sessionId…
//   people/{uid}                        waiting | in | left | denied | removed, attendance
//   signals/{uid}                       connection offer (host) / answer (participant)
//   chat/{id}                           messages during the class
//
// The host is the class's teacher (or an admin with the classes permission
// when the teacher isn't there). Students wait until the host lets them in.
//
// Scheduled time: a class can be opened from OPEN_EARLY_MIN before its start and
// ends automatically at its scheduled end (start + duration) – the host's browser
// ends it on time, and the server ends it on the next check-in or clean-up if not.
// Before starting a class, the host enters its title (required for recurring
// classes, whose titles are placeholders until then).
// ============================================================================
import { Router } from "express";
import { db, C } from "../firebase.js";
import { ah, fail, nowIso, newId, str, listData, getMany } from "../util.js";
import { canAccess, canSeeAll, setClassTitle } from "./meetings.js";
import { logActivity } from "../services/core.js";
import { finishAbandonedRecordings } from "./recordings.js";
import { recomputeForMeeting } from "../services/teacherPayments.js";
import express from "express";
import { LK_MAX_SPEAKERS, livekitOn, publicUrl, joinToken, updatePerson, pushRoom, sendToRoom, removeFromRoom, closeRoom, webhookReceiver } from "../services/livekit.js";

const router = Router();
export const OPEN_EARLY_MIN = 15; // the class can be opened this long before the start
const timeUp = (m, at = Date.now()) => !!m?.endAt && at >= new Date(m.endAt).getTime();
export const PING_SEC = 120; // browsers in a class check in this often
const STALE_MS = 6 * 60 * 1000; // no check-in for this long → treated as gone

const roomRef = (id) => db.collection(C.liveRooms).doc(id);
const peopleOf = (id) => roomRef(id).collection("people");
const sec = (a, b) => Math.max(0, Math.round((new Date(b).getTime() - new Date(a).getTime()) / 1000));
const displayName = (u) => (u.role === "teacher" ? `${u.name} (Teacher)` : u.role === "admin" ? `${u.name} (Admin)` : u.role === "guest" ? `${u.name} (Guest)` : u.name);

async function loadMeeting(req) {
  const snap = await db.collection(C.meetings).doc(req.params.id).get();
  if (!snap.exists) fail(404, "Class not found");
  const m = { id: snap.id, ...snap.data() };
  if (!canAccess(req.user, m)) fail(404, "Class not found");
  return m;
}

// Who runs the class: its teacher, or an admin with the classes permission
const mayHost = (user, m) => (user.role === "teacher" && m.teacherId === user.id) || (user.role === "admin" && canSeeAll(user));

function checkWindow(user, m) {
  if (m.status === "cancelled") fail(400, "This class was cancelled", "cancelled");
  // The class ends automatically at its scheduled end – no one can open it after that
  if (timeUp(m)) fail(400, user.role === "admin" ? "The scheduled time of this class is over. To hold it, reschedule it to a new time first." : "The scheduled time of this class is over.", "finished");
  if (user.role === "admin") return; // admins can open a class early
  const opens = new Date(m.startAt).getTime() - OPEN_EARLY_MIN * 60000;
  if (Date.now() < opens) fail(400, `The class opens ${OPEN_EARLY_MIN} minutes before it starts`, "too_early");
}

const meetingInfo = (m, teacherName) => ({ id: m.id, title: m.title, titlePending: !!m.titlePending, subject: m.subject || "", teacherName, startAt: m.startAt, endAt: m.endAt, durationMin: m.durationMin || null, isDemo: !!m.isDemo });

// Every stretch of time in the class is kept as its own interval {from, to}, so a
// network drop and rejoin shows as two intervals (services/attendance.js merges them)
const MAX_INTERVALS = 100;
function closeFields(p, at) {
  if (!p.openSince) return {};
  const end = at < p.openSince ? p.openSince : at;
  const list = [...(p.intervals || [])];
  const last = list[list.length - 1];
  if (last && !last.to) last.to = end;
  else list.push({ from: p.openSince, to: end }); // started before intervals were recorded
  return { openSince: null, lastLeftAt: end, totalSec: (p.totalSec || 0) + sec(p.openSince, end), intervals: list.slice(-MAX_INTERVALS) };
}
function openFields(p, now, sessionId) {
  const intervals = p.openSince ? p.intervals || [] : [...(p.intervals || []), { from: now, to: null }].slice(-MAX_INTERVALS);
  return {
    status: "in",
    openSince: p.openSince || now,
    intervals,
    firstJoinedAt: p.firstJoinedAt || now,
    joins: (p.joins || 0) + (p.openSince ? 0 : 1),
    admittedSession: sessionId,
    lastSeenAt: now,
    hand: false,
  };
}

async function refreshCount(meetingId) {
  const agg = await peopleOf(meetingId).where("status", "==", "in").count().get();
  await roomRef(meetingId).update({ inClass: agg.data().count }).catch(() => {});
  await pushRoom(meetingId).catch(() => {});
}

// Send one person's stored status / rights to their live connection
async function syncPerson(meetingId, uid) {
  const p = (await peopleOf(meetingId).doc(uid).get()).data();
  if (p) await updatePerson(meetingId, { ...p, uid });
  return p;
}

// What the browser needs to connect to the meeting server
async function connectInfo(meetingId, user) {
  if (!livekitOn()) return null;
  const p = (await peopleOf(meetingId).doc(user.id).get()).data() || { status: "waiting" };
  return { url: publicUrl(), token: await joinToken(meetingId, user, p) };
}

// People whose browser stopped checking in: close their time at the last check-in
async function sweepStale(meetingId) {
  const cutoff = new Date(Date.now() - STALE_MS).toISOString();
  const list = listData(await peopleOf(meetingId).where("status", "==", "in").get()).filter((p) => (p.lastSeenAt || "") < cutoff);
  for (const p of list) await peopleOf(meetingId).doc(p.id).update({ status: "left", ...closeFields(p, p.lastSeenAt || nowIso()) });
  if (list.length) await refreshCount(meetingId);
}

// ---- Class info before joining ----------------------------------------------------
router.get(
  "/meetings/:id/live",
  ah(async (req, res) => {
    const m = await loadMeeting(req);
    const room = (await roomRef(m.id).get()).data() || null;
    const teacher = (await db.collection(C.users).doc(m.teacherId).get()).data();
    const hostHere = room?.status === "live";
    // An admin only hosts when the teacher hasn't opened the class
    const asHost = mayHost(req.user, m) && (req.user.role === "teacher" || !hostHere || room.hostId === req.user.id);
    let windowError = null;
    try {
      checkWindow(req.user, m);
    } catch (e) {
      windowError = { message: e.message, code: e.code };
    }
    res.json({ meeting: meetingInfo(m, teacher?.name || "Teacher"), role: asHost ? "host" : "participant", live: hostHere, hostName: hostHere ? room.hostName || "" : "", inClass: hostHere ? room.inClass || 0 : 0, recording: hostHere && !!room.recording, windowError, pingSec: PING_SEC });
  })
);

// ---- Enter: the host opens the class; everyone else asks to join -------------------
router.post(
  "/meetings/:id/live/enter",
  ah(async (req, res) => {
    const m = await loadMeeting(req);
    checkWindow(req.user, m);
    const now = nowIso();
    const ref = roomRef(m.id);
    const room = (await ref.get()).data() || null;
    const live = room?.status === "live";
    const host = mayHost(req.user, m) && (req.user.role === "teacher" || !live || room.hostId === req.user.id);
    // The host names the class before it starts (a recurring class must get its real title)
    if (host && !m.isDemo) {
      const typed = str(req.body?.title, 120);
      if (typed && typed !== m.title) m.title = await setClassTitle(m, typed, req.user);
      else if (typed && m.titlePending) await setClassTitle(m, typed, req.user);
      else if (m.titlePending && !live) fail(400, "Enter the title of today's class before you start it", "title_required");
    }
    const meRef = peopleOf(m.id).doc(req.user.id);
    const me = (await meRef.get()).data() || {};
    const base = { uid: req.user.id, name: displayName(req.user), role: req.user.role };

    if (host) {
      let sessionId = room?.sessionId;
      if (!live) {
        // New session: anyone still marked "in" from an earlier session is closed off
        sessionId = newId();
        if (room?.recording?.id) await finishAbandonedRecordings(m.id).catch(() => {});
        const stale = listData(await peopleOf(m.id).where("status", "==", "in").get());
        for (const p of stale) await peopleOf(m.id).doc(p.id).update({ status: "left", ...closeFields(p, p.lastSeenAt || now) });
      }
      await ref.set(
        {
          meetingId: m.id,
          title: m.title,
          status: "live",
          sessionId,
          hostId: req.user.id,
          hostName: displayName(req.user),
          startedAt: live ? room.startedAt : now,
          endedAt: null,
          speakers: live && room.hostId === req.user.id ? room.speakers || [null, null] : [null, null],
          screen: false,
          hostCam: false,
          hostMic: false,
          board: false,
          allowDraw: false,
          chatOn: live ? room.chatOn !== false : true,
          recording: live ? room.recording || null : null,
        },
        { merge: true }
      );
      await meRef.set({ ...base, ...openFields(me, now, sessionId), isHost: true, canSpeak: true, canVideo: true }, { merge: true });
      await refreshCount(m.id);
      if (!live) {
        // The class has been conducted → it needs an attendance form (services/attendance.js)
        // (Demo classes are kept out of attendance, sessions and teacher payments)
        await db.collection(C.meetings).doc(m.id).update(m.isDemo ? { demoHeld: true, liveStartedAt: m.liveStartedAt || now } : { hadLiveClass: true, liveStartedAt: m.liveStartedAt || now }).catch(() => {});
        if (m.isDemo && m.demoId) await db.collection(C.demoRequests).doc(m.demoId).update({ heldAt: now }).catch(() => {});
        // A held class counts towards the teacher's session (payment due when all are held)
        else if (!m.hadLiveClass) recomputeForMeeting(m);
        await logActivity(req, "class.live_start", { targetType: "meeting", targetId: m.id, summary: `Started the live class "${m.title}"` });
      }
      return res.json({ role: "host", sessionId, livekit: await connectInfo(m.id, req.user) });
    }

    // Participant
    if (!room) await ref.set({ meetingId: m.id, title: m.title, status: "idle", hostId: null, sessionId: null, inClass: 0 }, { merge: true });
    if (live && me.status === "removed" && me.removedSession === room.sessionId) fail(403, "The teacher removed you from this class", "removed");
    const staff = ["teacher", "admin"].includes(req.user.role); // students and demo guests wait to be let in
    const rejoin = live && me.admittedSession === room.sessionId; // was let in earlier this session
    if (live && (staff || rejoin)) {
      await meRef.set({ ...base, ...openFields(me, now, room.sessionId), isHost: false, canSpeak: staff, canVideo: staff }, { merge: true });
      await refreshCount(m.id);
      await syncPerson(m.id, req.user.id);
      return res.json({ role: "participant", status: "in", livekit: await connectInfo(m.id, req.user) });
    }
    await meRef.set({ ...base, status: "waiting", requestedAt: now, isHost: false, canSpeak: false, canVideo: false, hand: false, openSince: me.openSince || null, totalSec: me.totalSec || 0 }, { merge: true });
    await syncPerson(m.id, req.user.id);
    res.json({ role: "participant", status: "waiting", livekit: await connectInfo(m.id, req.user) });
  })
);

async function loadAsHost(req) {
  const m = await loadMeeting(req);
  const room = (await roomRef(m.id).get()).data();
  if (room?.status !== "live" || room.hostId !== req.user.id) fail(403, "Only the person running this class can do this", "not_host");
  return { m, room };
}

// ---- Host: let in / turn away (one person or everyone waiting) ---------------------
router.post(
  "/meetings/:id/live/admit",
  ah(async (req, res) => {
    const { m, room } = await loadAsHost(req);
    const now = nowIso();
    const allow = req.body.allow !== false;
    const ids = req.body.all ? listData(await peopleOf(m.id).where("status", "==", "waiting").get()).map((p) => p.id) : [str(req.body.userId, 60)];
    let n = 0;
    for (const uid of ids) {
      const ref = peopleOf(m.id).doc(uid);
      const p = (await ref.get()).data();
      if (!p || p.status !== "waiting") continue;
      await ref.update(allow ? openFields(p, now, room.sessionId) : { status: "denied", deniedAt: now });
      await syncPerson(m.id, uid);
      n++;
    }
    await refreshCount(m.id);
    res.json({ ok: true, count: n });
  })
);

// ---- Host: remove someone from the class -------------------------------------------
router.post(
  "/meetings/:id/live/remove",
  ah(async (req, res) => {
    const { m, room } = await loadAsHost(req);
    const uid = str(req.body.userId, 60);
    if (uid === req.user.id) fail(400, "You can't remove yourself");
    const ref = peopleOf(m.id).doc(uid);
    const p = (await ref.get()).data();
    if (!p) fail(404, "Not in this class");
    await ref.update({ status: "removed", removedSession: room.sessionId, canSpeak: false, canVideo: false, hand: false, ...closeFields(p, nowIso()) });
    await roomRef(m.id).collection("signals").doc(uid).delete().catch(() => {});
    await syncPerson(m.id, uid);
    await removeFromRoom(m.id, uid);
    if ((room.speakers || []).some((s) => s?.uid === uid)) await roomRef(m.id).update({ speakers: (room.speakers || []).map((s) => (s?.uid === uid ? null : s)) });
    await refreshCount(m.id);
    await logActivity(req, "class.live_remove", { targetType: "meeting", targetId: m.id, summary: `Removed ${p.name} from "${m.title}"` });
    res.json({ ok: true });
  })
);

// ---- Leave (also sent by the browser when the tab closes) ---------------------------
router.post(
  "/meetings/:id/live/leave",
  ah(async (req, res) => {
    const m = await loadMeeting(req);
    const ref = peopleOf(m.id).doc(req.user.id);
    const p = (await ref.get()).data();
    if (p && (p.status === "in" || p.status === "waiting")) {
      await ref.update({ status: "left", hand: false, ...closeFields(p, nowIso()) });
      await roomRef(m.id).collection("signals").doc(req.user.id).delete().catch(() => {});
      await refreshCount(m.id);
    }
    res.json({ ok: true });
  })
);

// ---- Check-in every PING_SEC while the class page is open --------------------------
router.post(
  "/meetings/:id/live/ping",
  ah(async (req, res) => {
    const m = await loadMeeting(req);
    const room = (await roomRef(m.id).get()).data();
    // Scheduled time over: end the class for everyone (the host's browser normally does this)
    if (room?.status === "live" && timeUp(m)) {
      await endAtScheduledTime(m);
      return res.json({ status: "ended", reason: "time_up", me: null });
    }
    const ref = peopleOf(m.id).doc(req.user.id);
    const p = (await ref.get()).data();
    if (p?.status === "in") await ref.update({ lastSeenAt: nowIso() });
    if (room?.status === "live" && room.hostId === req.user.id) await sweepStale(m.id);
    res.json({ status: room?.status || "idle", me: p?.status || null, endAt: m.endAt });
  })
);

// ---- Host: end the class for everyone ------------------------------------------------
export async function endRoom(meetingId, at = nowIso()) {
  const ref = roomRef(meetingId);
  const people = listData(await peopleOf(meetingId).get());
  for (const p of people) {
    // Someone whose browser went quiet is counted until their last check-in
    const gone = p.lastSeenAt && Date.now() - new Date(p.lastSeenAt).getTime() > STALE_MS;
    if (p.status === "in") await peopleOf(meetingId).doc(p.id).update({ status: "left", hand: false, ...closeFields(p, gone ? p.lastSeenAt : at) });
    else if (p.status === "waiting") await peopleOf(meetingId).doc(p.id).update({ status: "left" });
  }
  const signals = await ref.collection("signals").get();
  for (const d of signals.docs) await d.ref.delete();
  await ref.update({ status: "ended", endedAt: at, inClass: 0, speakers: [null, null], screen: false, board: false });
  // Everyone's browser sees the class has ended, then the meeting server closes it
  await pushRoom(meetingId).catch(() => {});
  setTimeout(() => closeRoom(meetingId).catch(() => {}), 3000);
  // A recording the teacher's browser didn't close keeps what was uploaded
  await finishAbandonedRecordings(meetingId).catch((e) => console.error("finish recordings", e.message));
}

router.post(
  "/meetings/:id/live/end",
  ah(async (req, res) => {
    const { m } = await loadAsHost(req);
    const auto = !!req.body?.timeUp && timeUp(m, Date.now() + 60000);
    await endRoom(m.id);
    await db.collection(C.meetings).doc(m.id).update({ liveEndedAt: nowIso(), hadLiveClass: true, ...(auto ? { autoEnded: true } : {}) }).catch(() => {});
    await logActivity(req, "class.live_end", { targetType: "meeting", targetId: m.id, summary: auto ? `"${m.title}" ended at its scheduled time` : `Ended the live class "${m.title}"` });
    res.json({ ok: true });
  })
);

// ---- Host: class options everyone sees (whiteboard open, students may draw, chat) ----
router.post(
  "/meetings/:id/live/state",
  ah(async (req, res) => {
    const { m } = await loadAsHost(req);
    const patch = {};
    for (const k of ["board", "allowDraw", "chatOn"]) if (typeof req.body?.[k] === "boolean") patch[k] = req.body[k];
    if (!Object.keys(patch).length) fail(400, "Nothing to change");
    await roomRef(m.id).update(patch);
    await pushRoom(m.id);
    res.json({ ok: true });
  })
);

// ---- Host: who may speak (at most MAX_SPEAKERS students are heard by everyone) -------
export const MAX_SPEAKERS = 2; // old browser-to-browser engine
const maxSpeakers = () => (livekitOn() ? LK_MAX_SPEAKERS : MAX_SPEAKERS);
router.post(
  "/meetings/:id/live/speak",
  ah(async (req, res) => {
    const { m, room } = await loadAsHost(req);
    const max = maxSpeakers();
    let speakers = [...(room.speakers || [null, null])].slice(0, max);
    while (speakers.length < max) speakers.push(null);
    const changed = [];
    if (req.body?.all) {
      // Stop every student from speaking
      const list = listData(await peopleOf(m.id).where("canSpeak", "==", true).get()).filter((p) => p.role === "student" && p.id !== req.user.id);
      for (const p of list) {
        await peopleOf(m.id).doc(p.id).update({ canSpeak: false, canVideo: false });
        changed.push(p.id);
      }
      speakers = speakers.map(() => null);
    } else {
      const uid = str(req.body?.userId, 60);
      const p = (await peopleOf(m.id).doc(uid).get()).data();
      if (!p || p.status !== "in") fail(404, "They aren't in the class");
      if (uid === req.user.id) fail(400, "You can always speak");
      if (req.body?.on) {
        if (!speakers.some((s) => s?.uid === uid)) {
          const free = speakers.indexOf(null);
          if (free === -1) fail(400, `Only ${max} students can speak at a time. Stop someone else first.`, "speakers_full");
          speakers[free] = { uid, name: p.name || "Student" };
        }
        await peopleOf(m.id).doc(uid).update({ canSpeak: true, canVideo: !!req.body.video, hand: false });
      } else {
        await peopleOf(m.id).doc(uid).update({ canSpeak: false, canVideo: false });
        speakers = speakers.map((s) => (s?.uid === uid ? null : s));
      }
      changed.push(uid);
    }
    await roomRef(m.id).update({ speakers });
    for (const uid of changed) await syncPerson(m.id, uid);
    await pushRoom(m.id);
    res.json({ ok: true, speakers });
  })
);

// ---- Raise / lower a hand (your own; the host can lower anyone's, or everyone's) -----
router.post(
  "/meetings/:id/live/hand",
  ah(async (req, res) => {
    const m = await loadMeeting(req);
    const room = (await roomRef(m.id).get()).data();
    if (room?.status !== "live") fail(400, "The class isn't live");
    const host = room.hostId === req.user.id;
    let ids;
    if (req.body?.all) {
      if (!host) fail(403, "Only the person running this class can do this", "not_host");
      ids = listData(await peopleOf(m.id).where("hand", "==", true).get()).map((p) => p.id);
    } else {
      const uid = req.body?.userId ? str(req.body.userId, 60) : req.user.id;
      if (uid !== req.user.id && !host) fail(403, "Only the person running this class can do this", "not_host");
      ids = [uid];
    }
    const on = !!req.body?.on && !req.body?.all && ids[0] === req.user.id;
    for (const uid of ids) {
      const ref = peopleOf(m.id).doc(uid);
      const p = (await ref.get()).data();
      if (!p || p.status !== "in") continue;
      await ref.update(on ? { hand: true, handAt: nowIso() } : { hand: false });
      await syncPerson(m.id, uid);
    }
    res.json({ ok: true });
  })
);

// ---- Chat during the class (kept until the class's records are cleaned up) ----------
const chatOf = (id) => roomRef(id).collection("chat");
async function loadInClass(req) {
  const m = await loadMeeting(req);
  const room = (await roomRef(m.id).get()).data();
  const me = (await peopleOf(m.id).doc(req.user.id).get()).data();
  if (room?.status !== "live" || me?.status !== "in") fail(403, "You're not in this class", "not_in_class");
  return { m, room, me };
}
const chatOut = (id, c) => ({ id, uid: c.uid, name: c.name, role: c.role, text: c.text, at: c.at?.toDate ? c.at.toDate().toISOString() : c.at });

router.get(
  "/meetings/:id/live/chat",
  ah(async (req, res) => {
    const { m } = await loadInClass(req);
    const qs = await chatOf(m.id).orderBy("at", "desc").limit(200).get();
    res.json({ messages: qs.docs.map((d) => chatOut(d.id, d.data())).reverse() });
  })
);

router.post(
  "/meetings/:id/live/chat",
  ah(async (req, res) => {
    const { m, room, me } = await loadInClass(req);
    const text = String(req.body?.text || "").trim().slice(0, 500);
    if (!text) fail(400, "Type a message");
    if (room.chatOn === false && room.hostId !== req.user.id) fail(403, "The teacher has turned off chat for students", "chat_off");
    const msg = { uid: req.user.id, name: me.name || req.user.name, role: me.role || req.user.role, text, at: nowIso() };
    const ref = await chatOf(m.id).add(msg);
    const out = chatOut(ref.id, msg);
    await sendToRoom(m.id, "chat", out);
    res.json({ message: out });
  })
);

// ---- Attendance (teacher of the class and admins) -----------------------------------
router.get(
  "/meetings/:id/live/attendance",
  ah(async (req, res) => {
    const m = await loadMeeting(req);
    if (!["teacher", "admin"].includes(req.user.role)) fail(403, "Only teachers and admins can see class attendance");
    const room = (await roomRef(m.id).get()).data() || null;
    const people = listData(await peopleOf(m.id).get());
    const byId = Object.fromEntries(people.map((p) => [p.id, p]));
    const students = await getMany(db, C.users, m.studentIds || []);
    const now = nowIso();
    const minutes = (p) => Math.round(((p?.totalSec || 0) + (p?.openSince ? sec(p.openSince, now) : 0)) / 60);
    const rows = (m.studentIds || []).map((id) => {
      const p = byId[id];
      return { userId: id, name: students[id]?.name || p?.name || "Student", joined: !!p?.firstJoinedAt, firstJoinedAt: p?.firstJoinedAt || null, lastLeftAt: p?.lastLeftAt || null, minutes: minutes(p), inClassNow: p?.status === "in" && room?.status === "live" };
    });
    const others = people.filter((p) => !(m.studentIds || []).includes(p.id) && p.firstJoinedAt).map((p) => ({ userId: p.id, name: p.name, role: p.role, minutes: minutes(p) }));
    res.json({ started: !!room?.startedAt, live: room?.status === "live", startedAt: room?.startedAt || null, endedAt: room?.endedAt || null, students: rows, others });
  })
);

// The scheduled duration is over: end the room and mark the class as held + auto-ended
export async function endAtScheduledTime(m) {
  const room = (await roomRef(m.id).get()).data();
  if (room?.status !== "live") return false;
  await endRoom(m.id, m.endAt < nowIso() ? m.endAt : nowIso());
  await db.collection(C.meetings).doc(m.id).update({ liveEndedAt: nowIso(), ...(m.isDemo ? {} : { hadLiveClass: true }), autoEnded: true }).catch(() => {});
  await logActivity(null, "class.live_end", { actor: { id: null, name: "System", role: "system" }, targetType: "meeting", targetId: m.id, summary: `"${m.title}" ended automatically at its scheduled time` });
  return true;
}

// ---- Scheduled clean-up: end classes whose scheduled time is over -------------------
export async function closeForgottenRooms() {
  const live = listData(await db.collection(C.liveRooms).where("status", "==", "live").get());
  let n = 0;
  for (const r of live) {
    const snap = await db.collection(C.meetings).doc(r.id).get();
    const m = snap.exists ? { id: snap.id, ...snap.data() } : null;
    if (!m) {
      await endRoom(r.id);
      n++;
    } else if (timeUp(m)) {
      await endAtScheduledTime(m);
      n++;
    } else await sweepStale(r.id);
  }
  return n;
}

// ---- Meeting server events (LiveKit webhook, signed with the API secret) ------------
// A browser that drops off (closed laptop, lost network) is seen here within
// seconds, so attendance closes at the real time; when it comes back, the person
// is put back in the class with their rights (a reconnect uses the old join token).
export const liveWebhook = Router();
liveWebhook.post(
  "/live/webhook",
  express.raw({ type: () => true, limit: "256kb" }),
  ah(async (req, res) => {
    if (!livekitOn()) return res.status(404).end();
    let ev;
    try {
      ev = await webhookReceiver().receive(Buffer.from(req.body || "").toString("utf8"), req.get("Authorization"));
    } catch {
      return res.status(401).end();
    }
    res.json({ ok: true });
    const mid = ev.room?.name;
    const uid = ev.participant?.identity;
    if (!mid || !uid || !["participant_joined", "participant_left"].includes(ev.event)) return;
    try {
      const room = (await roomRef(mid).get()).data();
      const ref = peopleOf(mid).doc(uid);
      const p = (await ref.get()).data();
      if (!room || !p) return;
      const now = nowIso();
      if (ev.event === "participant_left") {
        if (p.status === "in" && room.status === "live" && room.hostId !== uid) {
          await ref.update({ status: "left", hand: false, ...closeFields(p, now) });
          await refreshCount(mid);
        }
        return;
      }
      // Joined (or rejoined after a drop)
      if (p.status === "left" && room.status === "live" && p.admittedSession === room.sessionId) {
        await ref.update(openFields(p, now, room.sessionId));
        await refreshCount(mid);
      }
      await syncPerson(mid, uid);
      await pushRoom(mid);
    } catch (e) {
      console.error("[live webhook]", e.message);
    }
  })
);

export default router;
