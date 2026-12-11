// ============================================================================
// CLASS RECORDINGS – recorded in the teacher's browser, no outside service.
//
// The teacher's browser mixes what the class sees and hears into one video
// and uploads it in pieces straight into the project's Firebase Storage
// (a resumable upload made by this API, so the browser never gets any key).
// Every class is recorded automatically once the teacher joins; no one in the
// class sees a recording sign.
//
// Watching: admins with the "recordings" permission, and the students of the
// class in their "My recordings" page (stream, download, delete from their own
// library – the academy's copy stays). Each student's library has
// STUDENT_RECORDING_QUOTA_GB of space. Recordings are deleted
// automatically RECORDING_RETENTION_DAYS after the class, and a new recording
// can't start once RECORDING_STORAGE_CAP_GB (default 1 GB) is used. The rest of
// the bucket is kept for learning materials (services/storage.js).
// ============================================================================
import crypto from "crypto";
import fsp from "fs/promises";
import { execFile } from "child_process";
import { Router } from "express";
import config from "../config.js";
import { db, C, bucket, FieldValue } from "../firebase.js";
import { ah, fail, nowIso, addDays, listData, getMany, str, plural } from "../util.js";
import { requireRole, requirePerm } from "../middleware.js";
import { audit, logActivity, hasPerm } from "../services/core.js";
import { recordingBytes, storageUsage, storageProvider, clearStorageCache } from "../services/storage.js";
import { makeSeekable } from "../services/webmSeekable.js";
import { pushRoom } from "../services/livekit.js";
import { canAccess } from "./meetings.js";
import { intervalsOf, mergeIntervals } from "../services/attendance.js";

// Who was in the class while this recording ran, lined up with the video (seconds from
// its start) – from the classroom's join/leave times. The host (who records) is left out.
async function attendeesOf(r) {
  if (!r.meetingId || !r.startedAt) return { attendees: [], studentCount: 0 };
  const t0 = Date.parse(r.startedAt);
  const t1 = r.endedAt ? Date.parse(r.endedAt) : r.durationSec ? t0 + r.durationSec * 1000 : Date.now();
  const qs = await db.collection(C.liveRooms).doc(r.meetingId).collection("people").get();
  const at = (iso) => Math.max(0, Math.round((Date.parse(iso) - t0) / 1000));
  const attendees = [];
  for (const p of listData(qs)) {
    if (p.id === r.teacherId || p.id === r.startedBy) continue;
    const clipped = mergeIntervals(intervalsOf(p))
      .map((i) => ({ from: Math.max(Date.parse(i.from), t0), to: Math.min(Date.parse(i.to), t1) }))
      .filter((i) => i.to > i.from)
      .map((i) => ({ from: new Date(i.from).toISOString(), to: new Date(i.to).toISOString() }));
    if (!clipped.length) continue;
    attendees.push({
      name: p.name || "Guest",
      role: p.role === "guest" ? "student" : p.role || "student",
      visits: clipped.map((i) => ({ joinedAtSec: at(i.from), leftAtSec: at(i.to), joinedAt: i.from, leftAt: i.to })),
      totalSec: clipped.reduce((a, i) => a + Math.round((Date.parse(i.to) - Date.parse(i.from)) / 1000), 0),
    });
  }
  attendees.sort((a, b) => a.visits[0].joinedAtSec - b.visits[0].joinedAtSec || a.name.localeCompare(b.name));
  return { attendees, studentCount: attendees.filter((a) => a.role === "student").length };
}

const router = Router();
const GB = 1024 ** 3;
const CHUNK = 4 * 1024 * 1024; // the browser uploads in 4 MiB pieces (a multiple of 256 KiB)
const MAX_HOURS = 4;
const roomRef = (id) => db.collection(C.liveRooms).doc(id);

// Origins allowed to upload (the resumable upload answers only this origin)
const allowedOrigins = () => {
  const base = new Set([config.portalUrl]);
  if (/\.web\.app$/.test(config.portalUrl)) base.add(config.portalUrl.replace(/\.web\.app$/, ".firebaseapp.com"));
  return base;
};

// Space used by recordings: what the bucket really holds (or the database total, whichever is larger)
async function usedBytes() {
  const list = listData(await db.collection(C.recordings).get());
  const fromDb = list.reduce((n, r) => n + (r.size || 0), 0);
  const fromBucket = await recordingBytes().catch(() => 0);
  return Math.max(fromDb, fromBucket);
}

// Recordings made by the old system (before 2026-11-19) keep the file under file.path
const pathOf = (r) => r.path || r.file?.path || "";
const norm = (r) => ({
  ...r,
  path: pathOf(r),
  status: r.status || (pathOf(r) ? "ready" : "failed"),
  startedAt: r.startedAt || r.createdAt || r.classStartAt || "",
  size: r.size || r.file?.size || 0,
  contentType: r.contentType || r.file?.contentType || "video/webm",
});

function playUrl(r) {
  const p = encodeURIComponent(r.path);
  if (bucket.local) return `${config.apiPublicUrl}/api/portal/storage/o/${p}?alt=media&token=${r.token}`;
  const host = config.useEmulators ? `http://${process.env.FIREBASE_STORAGE_EMULATOR_HOST}` : "https://firebasestorage.googleapis.com";
  return `${host}/v0/b/${bucket.name}/o/${p}?alt=media&token=${r.token}`;
}

// Ask the upload how many bytes it has (GCS resumable protocol)
async function uploadStatus(uri) {
  const r = await fetch(uri, { method: "PUT", headers: { "Content-Range": "bytes */*", "Content-Length": "0" } });
  if (r.status === 200 || r.status === 201) return { done: true };
  if (r.status === 308) {
    const m = /bytes=0-(\d+)/.exec(r.headers.get("range") || "");
    return { done: false, bytes: m ? Number(m[1]) + 1 : 0 };
  }
  return { gone: true, status: r.status };
}

/** Finish a recording: close the upload if the browser couldn't, then make it playable. */
async function finishRecording(id, { durationSec } = {}) {
  const ref = db.collection(C.recordings).doc(id);
  const r = (await ref.get()).data();
  if (!r || r.status !== "recording") return r;
  let failed = false;
  // The local Storage emulator takes each upload in one piece and can't report progress
  if (bucket.local) {
    // Files on this server: close the upload with what arrived
    const st = await bucket.uploadStatus(r.uploadUri);
    if (!st.gone && (!st.bytes || !(await bucket.finishUpload(r.uploadUri)))) failed = true;
  } else if (!config.useEmulators) try {
    const st = await uploadStatus(r.uploadUri);
    if (st.gone) failed = true;
    else if (!st.done) {
      if (!st.bytes) failed = true;
      else {
        const fin = await fetch(r.uploadUri, { method: "PUT", headers: { "Content-Range": `bytes */${st.bytes}`, "Content-Length": "0" } });
        if (fin.status !== 200 && fin.status !== 201) failed = true;
      }
    }
  } catch {
    failed = true;
  }
  const file = bucket.file(r.path);
  const [exists] = failed ? [false] : await file.exists();
  if (!exists) {
    await ref.update({ status: "failed", endedAt: nowIso(), uploadUri: null });
    return { ...r, status: "failed" };
  }
  const token = crypto.randomUUID();
  await file.setMetadata({ contentType: "video/webm", metadata: { firebaseStorageDownloadTokens: token } });
  const [meta] = await file.getMetadata();
  const endedAt = nowIso();
  const fields = {
    status: "ready",
    endedAt,
    durationSec: Number(durationSec) > 0 ? Math.round(Number(durationSec)) : Math.round((Date.parse(endedAt) - Date.parse(r.startedAt)) / 1000),
    size: Number(meta.size) || 0,
    token,
    uploadUri: null,
  };
  await ref.update(fields);
  await db.collection(C.meetings).doc(r.meetingId).update({ hasRecording: true }).catch(() => {});
  // Give it a length and an index so it can be skipped through. On our own server FFmpeg
  // does any size in seconds (in the background); otherwise small files now, big ones hourly.
  if (await hasFfmpeg()) makeRecordingSeekable(id).catch((e) => console.error("seekable recording", e.message));
  else if (fields.size <= INLINE_FIX_BYTES) await makeRecordingSeekable(id).catch((e) => console.error("seekable recording", e.message));
  return { ...r, ...fields };
}

// ---- Seekable recordings ------------------------------------------------------------
// The browser's recording has no length or index, so players can't jump ahead. Rewrite it
// once into a normal WebM (same video, nothing re-encoded – services/webmSeekable.js).
// The new copy is written next to the old one; only when it is complete and the right size
// does the recording switch to it, and then the old copy is removed.
const INLINE_FIX_BYTES = 300 * 1024 * 1024;
const MAX_FIX_TRIES = 3;
const MAX_FFMPEG_TRIES = 2;

// ---- FFmpeg (files on our own server) -------------------------------------------------
// FFmpeg rewrites the recording with a length and an index (no re-encoding, a few seconds
// for an hour of class) and, unlike the built-in rewriter, keeps everything up to a damaged
// or cut-off end – e.g. when the teacher's tab closed before the last piece was uploaded.
let ffmpegOk;
export async function hasFfmpeg() {
  if (!bucket.local) return false;
  if (ffmpegOk === undefined) ffmpegOk = await run("ffmpeg", ["-version"], 10000).then(() => true, () => false);
  return ffmpegOk;
}
function run(cmd, args, timeout) {
  return new Promise((resolve, reject) =>
    execFile(cmd, args, { timeout, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => (err ? reject(new Error(String(stderr || err.message).trim().split("\n").pop().slice(0, 200))) : resolve(stdout)))
  );
}
async function ffmpegSeekable(r, ref) {
  const src = bucket.file(r.path);
  const newPath = r.path.replace(/(-seekable)?\.webm$/i, "-seekable.webm");
  const dst = bucket.file(newPath);
  const tmp = `${dst._obj}.ffmpeg-${process.pid}.webm`;
  try {
    await run("ffmpeg", ["-v", "error", "-nostdin", "-y", "-fflags", "+genpts+discardcorrupt", "-err_detect", "ignore_err", "-i", src._obj, "-map", "0", "-c", "copy", "-f", "webm", tmp], 30 * 60000);
    const dur = Number((await run("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", tmp], 60000)).trim());
    if (!(dur > 0)) throw new Error("no video could be recovered from the file");
    const token = crypto.randomUUID();
    await fsp.rename(tmp, dst._obj);
    const size = (await fsp.stat(dst._obj)).size;
    await dst._writeMeta({ contentType: "video/webm", timeCreated: nowIso(), metadata: { firebaseStorageDownloadTokens: token } });
    await ref.update({ path: newPath, size, token, contentType: "video/webm", seekable: true, seekableAt: nowIso(), seekableBy: "ffmpeg", seekableError: FieldValue.delete(), durationSec: Math.round(dur) });
    if (newPath !== r.path) await src.delete({ ignoreNotFound: true }).catch(() => {});
    clearStorageCache();
    return true;
  } catch (e) {
    await fsp.rm(tmp, { force: true }).catch(() => {});
    await ref.update({ ffmpegTries: (r.ffmpegTries || 0) + 1, seekableError: `FFmpeg: ${String(e.message || e).slice(0, 280)}` });
    throw e;
  }
}
const needsFix = (r, ff) => r.status === "ready" && r.path && !r.seekable && /\.webm$/i.test(r.path) && (ff ? (r.ffmpegTries || 0) < MAX_FFMPEG_TRIES : (r.seekableTries || 0) < MAX_FIX_TRIES);
const fixing = new Set();

export async function makeRecordingSeekable(id) {
  const ref = db.collection(C.recordings).doc(id);
  const snap = await ref.get();
  if (!snap.exists) return false;
  const r = norm({ id, ...snap.data() });
  const ff = await hasFfmpeg();
  if (!needsFix(r, ff) || fixing.has(id)) return false;
  if (ff) {
    fixing.add(id);
    try {
      return await ffmpegSeekable(r, ref);
    } finally {
      fixing.delete(id);
    }
  }
  const src = bucket.file(r.path);
  const newPath = r.path.replace(/\.webm$/i, "-seekable.webm");
  const dst = bucket.file(newPath);
  const token = crypto.randomUUID();
  const ws = dst.createWriteStream({ resumable: !config.useEmulators && !bucket.local, contentType: "video/webm", metadata: { contentType: "video/webm", metadata: { firebaseStorageDownloadTokens: token } } });
  const failed = new Promise((_, rej) => ws.on("error", rej));
  failed.catch(() => {});
  const write = (b) => Promise.race([failed, new Promise((res, rej) => ws.write(b, (e) => (e ? rej(e) : res())))]);
  let out;
  try {
    out = await makeSeekable(async (start) => src.createReadStream({ start }), write);
    await Promise.race([failed, new Promise((res) => ws.end(res))]);
    const [meta] = await dst.getMetadata();
    if (Number(meta.size) !== out.bytes) throw new Error(`size check failed (${meta.size} ≠ ${out.bytes})`);
  } catch (e) {
    ws.destroy();
    await dst.delete({ ignoreNotFound: true }).catch(() => {});
    await ref.update({ seekableTries: (r.seekableTries || 0) + 1, seekableError: String(e.message || e).slice(0, 300) });
    throw e;
  }
  await ref.update({ path: newPath, size: out.bytes, token, contentType: "video/webm", seekable: true, seekableAt: nowIso(), seekableError: FieldValue.delete(), ...(out.durationSec > 0 ? { durationSec: out.durationSec } : {}) });
  await src.delete({ ignoreNotFound: true }).catch(() => {});
  clearStorageCache();
  return true;
}

/** Hourly: make every finished recording seekable (older ones and big ones included). */
export async function fixRecordings() {
  const ff = await hasFfmpeg();
  const list = listData(await db.collection(C.recordings).where("status", "==", "ready").get()).map(norm).filter((r) => needsFix(r, ff));
  let n = 0;
  for (const r of list) if (await makeRecordingSeekable(r.id).catch((e) => console.error("seekable recording", r.id, e.message))) n++;
  return n;
}

// ---- Teacher (the host of a running class) ------------------------------------------
async function loadHost(req) {
  const snap = await db.collection(C.meetings).doc(req.params.id).get();
  if (!snap.exists) fail(404, "Class not found");
  const m = { id: snap.id, ...snap.data() };
  if (!canAccess(req.user, m)) fail(404, "Class not found");
  const room = (await roomRef(m.id).get()).data();
  if (room?.status !== "live" || room.hostId !== req.user.id) fail(403, "Only the person running this class can record it", "not_host");
  return { m, room };
}

router.post(
  "/meetings/:id/live/recording/start",
  ah(async (req, res) => {
    const { m, room } = await loadHost(req);
    if (m.isDemo) fail(400, "Demo classes are never recorded", "no_recording");
    if (room.recording?.id) {
      // A recording that this browser lost (page reloaded): close it and start a new one
      await finishRecording(room.recording.id).catch(() => {});
    }
    const cap = config.recordingStorageCapGb * GB;
    if ((await usedBytes()) >= cap) fail(400, `Recording storage is full (${config.recordingStorageCapGb} GB). Ask an admin to delete old recordings.`, "storage_full");
    clearStorageCache();
    const origin = allowedOrigins().has(req.headers.origin) ? req.headers.origin : config.portalUrl;

    const ref = db.collection(C.recordings).doc();
    const day = (m.startAt || nowIso()).slice(0, 10);
    const path = `recordings/${day}/${ref.id}.webm`;
    const [uploadUri] = await bucket.file(path).createResumableUpload({ origin, metadata: { contentType: "video/webm" } });
    const teacher = (await db.collection(C.users).doc(m.teacherId).get()).data();
    const startedAt = nowIso();
    await ref.set({
      meetingId: m.id,
      title: m.title,
      subject: m.subject || "",
      teacherId: m.teacherId,
      teacherName: teacher?.name || "",
      studentIds: m.studentIds || [],
      classStartAt: m.startAt || startedAt,
      startedAt,
      startedBy: req.user.id,
      startedByName: req.user.name,
      status: "recording",
      path,
      uploadUri,
      size: 0,
      createdAt: startedAt,
      deleteAt: addDays(m.startAt || startedAt, config.recordingRetentionDays).toISOString(),
    });
    await roomRef(m.id).update({ recording: { id: ref.id, startedAt, by: req.user.name } });
    pushRoom(m.id).catch(() => {});
    await logActivity(req, "class.recording_start", { targetType: "meeting", targetId: m.id, summary: `Started recording "${m.title}"` });
    // (the local emulator only accepts an upload in one go, so the browser keeps it all until the end)
    res.json({ id: ref.id, uploadUrl: uploadUri, chunkBytes: config.useEmulators && !bucket.local ? 1024 * CHUNK : CHUNK, maxHours: MAX_HOURS });
  })
);

router.post(
  "/meetings/:id/live/recording/:rid/stop",
  ah(async (req, res) => {
    const snap = await db.collection(C.recordings).doc(req.params.rid).get();
    const r = snap.data();
    if (!r || r.meetingId !== req.params.id) fail(404, "Recording not found");
    if (r.startedBy !== req.user.id) fail(403, "Only the person who started the recording can stop it");
    const done = await finishRecording(snap.id, { durationSec: req.body?.durationSec });
    const room = (await roomRef(r.meetingId).get()).data();
    if (room?.recording?.id === snap.id) {
      await roomRef(r.meetingId).update({ recording: null });
      pushRoom(r.meetingId).catch(() => {});
    }
    await logActivity(req, "class.recording_stop", { targetType: "meeting", targetId: r.meetingId, summary: `Stopped recording "${r.title}"` });
    res.json({ status: done?.status || "failed" });
  })
);

/**
 * Scheduled / end of class: close recordings whose browser went away
 * (tab closed, crashed), so what was uploaded is kept.
 */
export async function finishAbandonedRecordings(meetingId) {
  let q = db.collection(C.recordings).where("status", "==", "recording");
  if (meetingId) q = q.where("meetingId", "==", meetingId);
  const list = listData(await q.get());
  let n = 0;
  for (const r of list) {
    const room = (await roomRef(r.meetingId).get()).data();
    const stillOn = room?.status === "live" && room.recording?.id === r.id;
    const tooLong = Date.now() - Date.parse(r.startedAt) > (MAX_HOURS + 1) * 3600000;
    if (stillOn && !tooLong && !meetingId) continue;
    // The teacher's browser is still sending the last pieces (the class has just ended):
    // let it finish – the 10-minute job saves the recording once the upload goes quiet
    if (!tooLong && bucket.local && r.uploadUri && (await bucket.uploadActive(r.uploadUri, 60000))) continue;
    await finishRecording(r.id).catch((e) => console.error("finish recording failed", e.message));
    if (room?.recording?.id === r.id) {
      await roomRef(r.meetingId).update({ recording: null }).catch(() => {});
      pushRoom(r.meetingId).catch(() => {});
    }
    n++;
  }
  return n;
}

/** Delete recordings past their retention period (hourly job). */
export async function cleanupRecordings() {
  const qs = await db.collection(C.recordings).where("deleteAt", "<=", nowIso()).get();
  for (const d of qs.docs) {
    const r = norm(d.data());
    if (r.status === "recording") continue;
    // Go by the class date and the current retention setting (older recordings were
    // saved with a shorter deleteAt): keep it until it really is that old
    const due = addDays(r.classStartAt || r.startedAt || r.createdAt || nowIso(), config.recordingRetentionDays).toISOString();
    if (due > nowIso()) {
      await d.ref.update({ deleteAt: due });
      continue;
    }
    if (r.path) await bucket.file(r.path).delete({ ignoreNotFound: true }).catch(() => {});
    await d.ref.delete();
    await db.collection(C.audit).add({ at: nowIso(), actorId: null, actorName: "System", action: "recording.auto_delete", targetType: "recording", targetId: d.id, summary: `Auto-deleted the recording of "${d.data().title}" after ${plural(config.recordingRetentionDays, "day")}` });
  }
  return qs.size;
}

// ---- Students: "My recordings" ---------------------------------------------------------
/**
 * A student's library: ready recordings of their classes they haven't deleted.
 * Filled oldest first up to their quota; the rest wait (no_space) until they free room.
 */
async function libraryOf(user) {
  const quota = config.studentRecordingQuotaGb * GB;
  const list = listData(await db.collection(C.recordings).where("studentIds", "array-contains", user.id).get())
    .map(norm)
    .filter((r) => r.status === "ready" && r.path && !(r.hiddenFor || []).includes(user.id))
    .sort((a, b) => (a.startedAt < b.startedAt ? -1 : 1));
  let used = 0;
  for (const r of list) {
    r.fits = used + (r.size || 0) <= quota;
    if (r.fits) used += r.size || 0;
  }
  return { list, used, quota };
}

async function loadOwn(req) {
  const { list } = await libraryOf(req.user);
  const r = list.find((x) => x.id === str(req.params.rid, 60));
  if (!r) fail(404, "Recording not found");
  return r;
}

/** An older recording without a playback link yet: make one. */
async function ensureToken(r) {
  if (r.token) return;
  const file = bucket.file(r.path);
  if (!(await file.exists())[0]) fail(404, "The video file of this recording is missing");
  r.token = crypto.randomUUID();
  await file.setMetadata({ metadata: { firebaseStorageDownloadTokens: r.token } });
  await db.collection(C.recordings).doc(r.id).update({ token: r.token });
}

const recName = (r) => `${String(r.title || "").replace(/[^\w\- ]+/g, "").trim() || "class"} ${String(r.startedAt).slice(0, 10)}.${/mp4/.test(r.contentType) || /\.mp4$/i.test(r.path) ? "mp4" : "webm"}`;

router.use("/recordings", requireRole("student"));

router.get(
  "/recordings",
  ah(async (req, res) => {
    const { list, used, quota } = await libraryOf(req.user);
    const n = await getMany(db, C.users, [...new Set(list.map((r) => r.teacherId))]);
    res.json({
      recordings: list
        .map((r) => ({
          id: r.id,
          meetingId: r.meetingId,
          title: r.title,
          subject: r.subject || "",
          teacherName: r.teacherName || n[r.teacherId]?.name || "",
          classStartAt: r.classStartAt,
          startedAt: r.startedAt,
          endedAt: r.endedAt || null,
          durationSec: r.durationSec || 0,
          size: r.size || 0,
          deleteAt: r.deleteAt,
          seekable: !!r.seekable,
          status: r.fits ? "ready" : "no_space",
        }))
        .reverse(),
      usedBytes: used,
      quotaBytes: quota,
      waitingBytes: list.filter((r) => !r.fits).reduce((s, r) => s + (r.size || 0), 0),
      retentionDays: config.recordingRetentionDays,
    });
  })
);

router.get(
  "/recordings/:rid/url",
  ah(async (req, res) => {
    const r = await loadOwn(req);
    if (!r.fits) fail(400, "Your recordings storage is full. Delete older recordings to make room for this one.", "no_space");
    await ensureToken(r);
    await logActivity(req, "recording.view", { targetType: "recording", targetId: r.id, summary: `${req.query.download ? "Downloaded" : "Watched"} the recording of "${r.title}"` }).catch(() => {});
    res.json({ url: playUrl(r), fileName: recName(r), ...(await attendeesOf(r).catch(() => ({ attendees: [], studentCount: 0 }))) });
  })
);

// Removes it from this student's library only (the academy's copy is kept)
router.delete(
  "/recordings/:rid",
  ah(async (req, res) => {
    const r = await loadOwn(req);
    await db.collection(C.recordings).doc(r.id).update({ hiddenFor: FieldValue.arrayUnion(req.user.id) });
    await logActivity(req, "recording.remove", { targetType: "recording", targetId: r.id, summary: `Deleted the recording of "${r.title}" from their recordings` }).catch(() => {});
    res.json({ ok: true });
  })
);

// ---- Admin ----------------------------------------------------------------------------
const shape = (r, n) => ({
  id: r.id,
  meetingId: r.meetingId,
  title: r.title,
  subject: r.subject,
  teacherName: r.teacherName || n[r.teacherId] || "",
  students: (r.studentIds || []).map((id) => n[id] || "Student"),
  classStartAt: r.classStartAt,
  startedAt: r.startedAt,
  endedAt: r.endedAt || null,
  durationSec: r.durationSec || 0,
  size: r.size || 0,
  status: r.status,
  seekable: !!r.seekable,
  startedByName: r.startedByName || "",
  deleteAt: r.deleteAt,
});

router.use("/admin/recordings", requireRole("admin"), requirePerm("recordings"));

router.get(
  "/admin/recordings",
  ah(async (req, res) => {
    let list = listData(await db.collection(C.recordings).get()).map(norm);
    if (req.query.meetingId) list = list.filter((r) => r.meetingId === req.query.meetingId);
    const n = Object.fromEntries(Object.values(await getMany(db, C.users, [...new Set(list.flatMap((r) => [r.teacherId, ...(r.studentIds || [])]))])).map((u) => [u.id, u.name]));
    const used = Math.max(list.reduce((s, r) => s + (r.size || 0), 0), await recordingBytes().catch(() => 0));
    res.json({
      recordings: list.map((r) => shape(r, n)).sort((a, b) => (a.startedAt < b.startedAt ? 1 : -1)),
      retentionDays: config.recordingRetentionDays,
      usedBytes: used,
      capBytes: config.recordingStorageCapGb * GB,
    });
  })
);

router.get(
  "/admin/recordings/:rid/url",
  ah(async (req, res) => {
    const snap = await db.collection(C.recordings).doc(str(req.params.rid, 60)).get();
    const r = snap.exists ? norm({ id: snap.id, ...snap.data() }) : null;
    if (!r || r.status !== "ready" || !r.path) fail(404, "This recording isn't ready");
    await ensureToken(r);
    await audit(req, "recording.view", { targetType: "recording", targetId: snap.id, summary: `Watched the recording of "${r.title}"` }).catch(() => {});
    res.json({ url: playUrl(r), fileName: recName(r), ...(await attendeesOf(r).catch(() => ({ attendees: [], studentCount: 0 }))) });
  })
);

router.delete(
  "/admin/recordings/:rid",
  ah(async (req, res) => {
    const ref = db.collection(C.recordings).doc(str(req.params.rid, 60));
    const snap = await ref.get();
    if (!snap.exists) fail(404, "Recording not found");
    const r = norm(snap.data());
    if (r.status === "recording") fail(400, "This class is still being recorded");
    if (r.path) await bucket.file(r.path).delete({ ignoreNotFound: true }).catch(() => {});
    await ref.delete();
    clearStorageCache();
    await audit(req, "recording.delete", { targetType: "recording", targetId: ref.id, summary: `Deleted the recording of "${r.title}"` }).catch(() => {});
    res.json({ ok: true });
  })
);

// ---- Admin: storage overview (provider, usage, limits) --------------------------------
router.get(
  "/admin/storage",
  requireRole("admin"),
  ah(async (req, res) => {
    if (!["recordings", "materials", "settings", "backups"].some((p) => hasPerm(req.user, p))) fail(403, "Your admin account doesn't have access to storage");
    const [usage, provider] = await Promise.all([storageUsage({ fresh: !!req.query.fresh }), storageProvider()]);
    res.json({ ...usage, provider });
  })
);

export default router;
