// ============================================================================
// LIVEKIT – the meeting server on our own machine (open source, self-hosted).
//
// Browsers send their camera, microphone and screen to LiveKit once; LiveKit
// passes them on to the others (an "SFU"), with its own relay (TURN on 443) for
// networks that block direct connections. This API is still the one place that
// decides who is in a class: it hands out join tokens and changes what each
// person may do (speak, use the camera) – a browser can't give itself rights.
//
// Real-time class state lives on the server now, not in Firestore listeners:
//   • room metadata          → the class options (speakers, whiteboard, chat on…)
//   • participant attributes → each person's status (waiting / in), hand, speak
//   • data messages          → whiteboard, reactions and chat
// Firestore keeps only the records: attendance times, chat log, recordings.
// ============================================================================
import { AccessToken, RoomServiceClient, WebhookReceiver, TrackSource, DataPacket_Kind } from "livekit-server-sdk";

const env = process.env;
export const livekitOn = () => !!(env.LIVEKIT_API_KEY && env.LIVEKIT_API_SECRET && env.LIVEKIT_URL);
// The address browsers connect to (wss://live.example.com) and the one this API uses (local)
export const publicUrl = () => env.LIVEKIT_URL;
// Students the teacher can let speak at the same time (the media server has no fixed slots;
// the old browser-to-browser engine had two)
export const LK_MAX_SPEAKERS = 15;
const apiUrl = () => env.LIVEKIT_API_URL || "http://127.0.0.1:7880";

let svc;
const rooms = () => (svc ||= new RoomServiceClient(apiUrl(), env.LIVEKIT_API_KEY, env.LIVEKIT_API_SECRET));
let rx;
export const webhookReceiver = () => (rx ||= new WebhookReceiver(env.LIVEKIT_API_KEY, env.LIVEKIT_API_SECRET));

// What each kind of person may send. Students: camera always (seen by the teacher
// only – their browser limits who may receive it), microphone only when allowed.
export function permsFor(p) {
  if (p.status !== "in") return { canSubscribe: false, canPublish: false, canPublishData: false, canPublishSources: [], canUpdateMetadata: false };
  const sources = [TrackSource.CAMERA];
  if (p.isHost) sources.push(TrackSource.MICROPHONE, TrackSource.SCREEN_SHARE, TrackSource.SCREEN_SHARE_AUDIO); // + the device sound shared with the screen
  else if (p.canSpeak) sources.push(TrackSource.MICROPHONE);
  return { canSubscribe: true, canPublish: true, canPublishData: true, canPublishSources: sources, canUpdateMetadata: false };
}

// The fields of a person the other browsers see (strings only – LiveKit attributes)
export function attrsFor(p) {
  return {
    uid: String(p.uid || p.id || ""),
    role: String(p.role || "student"),
    status: String(p.status || "waiting"),
    isHost: p.isHost ? "1" : "",
    canSpeak: p.canSpeak ? "1" : "",
    canVideo: p.canVideo ? "1" : "",
    hand: p.hand ? "1" : "",
    handAt: p.hand && p.handAt ? String(p.handAt) : "",
    requestedAt: p.requestedAt ? String(p.requestedAt) : "",
  };
}

/** A join token for one person in one class (valid 6 hours – longer than any class). */
export async function joinToken(meetingId, user, p) {
  const at = new AccessToken(env.LIVEKIT_API_KEY, env.LIVEKIT_API_SECRET, {
    identity: user.id,
    name: p.name || user.name,
    ttl: "6h",
    attributes: attrsFor({ ...p, uid: user.id }),
  });
  const perm = permsFor(p);
  at.addGrant({ room: meetingId, roomJoin: true, ...perm });
  return at.toJwt();
}

const quiet = (fn) => fn().catch((e) => (String(e?.message || e).match(/not found|does not exist|404/i) ? null : console.warn("[livekit]", e?.message || e)));

/** Push a person's new status / rights to their live connection (if they're connected). */
export function updatePerson(meetingId, p) {
  if (!livekitOn()) return Promise.resolve();
  return quiet(() => rooms().updateParticipant(meetingId, p.uid || p.id, { attributes: attrsFor(p), permission: permsFor(p) }));
}

/** The class options everyone sees (room metadata, JSON). */
export function setRoomState(meetingId, state) {
  if (!livekitOn()) return Promise.resolve();
  return quiet(async () => {
    try {
      await rooms().updateRoomMetadata(meetingId, JSON.stringify(state));
    } catch (e) {
      // The room is made when the first person connects; make it now so the state is there
      if (!/not found|does not exist/i.test(String(e?.message))) throw e;
      await rooms().createRoom({ name: meetingId, emptyTimeout: 300, departureTimeout: 20, metadata: JSON.stringify(state) });
    }
  });
}

/** A message from the server to everyone in the class (e.g. a chat message). */
export function sendToRoom(meetingId, topic, payload, identities) {
  if (!livekitOn()) return Promise.resolve();
  const data = new TextEncoder().encode(JSON.stringify(payload));
  return quiet(() => rooms().sendData(meetingId, data, DataPacket_Kind.RELIABLE, { topic, destinationIdentities: identities || [] }));
}

export function removeFromRoom(meetingId, uid) {
  if (!livekitOn()) return Promise.resolve();
  return quiet(() => rooms().removeParticipant(meetingId, uid));
}

// The part of the room record every browser in the class may see
export function publicRoom(r) {
  if (!r) return { status: "idle" };
  return {
    status: r.status || "idle",
    sessionId: r.sessionId || null,
    hostId: r.hostId || null,
    hostName: r.hostName || "",
    title: r.title || "",
    startedAt: r.startedAt || null,
    endedAt: r.endedAt || null,
    speakers: r.speakers || [null, null],
    maxSpeakers: LK_MAX_SPEAKERS,
    board: !!r.board,
    allowDraw: !!r.allowDraw,
    chatOn: r.chatOn !== false,
    recording: r.recording ? { startedAt: r.recording.startedAt || null, by: r.recording.by || "" } : null,
    inClass: r.inClass || 0,
  };
}

/** Send the stored room record to everyone connected (after any change to it). */
export async function pushRoom(meetingId) {
  if (!livekitOn()) return;
  const { db, C } = await import("../firebase.js");
  const r = (await db.collection(C.liveRooms).doc(meetingId).get()).data();
  await setRoomState(meetingId, publicRoom(r));
}

/** The class is over: disconnect everyone. */
export function closeRoom(meetingId) {
  if (!livekitOn()) return Promise.resolve();
  return quiet(() => rooms().deleteRoom(meetingId));
}
