// ============================================================
// LIVE CLASS ENGINE ON LIVEKIT – our own meeting server (open source).
//
// Same behaviour and the same interface as the browser-to-browser engine in
// live.js (HostEngine / ParticipantEngine), so the class screens are unchanged:
//   • the teacher's camera, microphone and shared screen go to everyone
//   • a student's microphone is sent only after the teacher lets them speak
//     (the server enforces it); at most room.maxSpeakers (15) speakers are heard by everyone
//   • a student's camera is seen by the teacher only – unless they are one of
//     the speakers (their browser tells the server who may receive it)
//   • whiteboard, reactions and chat travel as data messages
// Each browser sends once to the meeting server, which passes it on (so a
// group class doesn't need a big upload from the teacher), and its relay (TURN
// on port 443) gets through networks that block direct connections.
// The API decides who is in the class: waiting / admitted / speaking rights
// come from it as participant attributes, the class options as room metadata.
// ============================================================
import { Room, RoomEvent, Track, ConnectionState, DisconnectReason, VideoQuality, VideoPresets, AudioPresets } from "livekit-client";
import { api } from "./api.js";
import { getMic, getCam, saveDevice, mediaErrorText } from "./live.js";

// Sound shared with the screen (videos, music): stereo, high quality, never paused in quiet parts
// (no RED: plain Opus plays on every phone and browser)
const SCREEN_AUDIO = { audioPreset: AudioPresets.musicHighQualityStereo, forceStereo: true, dtx: false, red: false };

const MAX_DATA = 14000; // bigger messages go as a text stream (split up by LiveKit)
const BIG_TOPIC = "class-big";

const parseJson = (s) => {
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
};
const yes = (v) => v === "1" || v === "true";

function personOf(p) {
  const a = p.attributes || {};
  const pub = (src) => p.getTrackPublication(src);
  const on = (src) => {
    const x = pub(src);
    return !!x && !x.isMuted;
  };
  return {
    id: p.identity,
    uid: p.identity,
    name: p.name || "Guest",
    role: a.role || "student",
    status: a.status || "waiting",
    isHost: yes(a.isHost),
    canSpeak: yes(a.canSpeak),
    canVideo: yes(a.canVideo),
    hand: yes(a.hand),
    handAt: a.handAt || null,
    requestedAt: a.requestedAt || "",
    micOn: on(Track.Source.Microphone),
    camOn: on(Track.Source.Camera),
  };
}

class Emitter {
  constructor(onChange) {
    this.onChange = onChange;
    this.version = 0;
    this.listeners = new Set();
    this.chatFns = new Set();
  }
  emit() {
    this.version++;
    this.onChange?.(this.version);
  }
  /** Listen to messages on the data link (whiteboard, reactions). */
  onData(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
  deliver(msg, from) {
    this.listeners.forEach((fn) => fn(msg, from));
  }
}

// ------------------------------------------------------------ shared connection
class LkEngine extends Emitter {
  constructor({ mid, uid, livekit, onChange, onError }) {
    super(onChange);
    Object.assign(this, { mid, uid, livekit, onError });
    this.isLiveKit = true;
    this.room = null;
    this.people = [];
    this.closed = false;
    this.streamCache = new Map(); // key → { ids, stream }
    this.gen = 1;
    this.lk = new Room({
      adaptiveStream: false, // our own <video> elements: we choose the quality ourselves
      dynacast: true,
      disconnectOnPageLeave: false,
      publishDefaults: {
        simulcast: true,
        videoSimulcastLayers: [VideoPresets.h180],
        screenShareEncoding: { maxBitrate: 1_200_000, maxFramerate: 15 },
        dtx: true,
        red: true,
      },
    });
    const r = this.lk;
    const refresh = () => this.refresh();
    [
      RoomEvent.ParticipantConnected,
      RoomEvent.ParticipantDisconnected,
      RoomEvent.ParticipantAttributesChanged,
      RoomEvent.TrackPublished,
      RoomEvent.TrackUnpublished,
      RoomEvent.TrackSubscribed,
      RoomEvent.TrackUnsubscribed,
      RoomEvent.TrackMuted,
      RoomEvent.TrackUnmuted,
      RoomEvent.LocalTrackPublished,
      RoomEvent.LocalTrackUnpublished,
      RoomEvent.ConnectionQualityChanged,
      RoomEvent.RoomMetadataChanged,
    ].forEach((ev) => r.on(ev, refresh));
    r.on(RoomEvent.ConnectionStateChanged, () => this.onConnState());
    r.on(RoomEvent.Reconnected, () => this.onReconnected?.());
    r.on(RoomEvent.Disconnected, (reason) => this.onDisconnected(reason));
    r.on(RoomEvent.DataReceived, (payload, participant, _kind, topic) => {
      const msg = parseJson(new TextDecoder().decode(payload));
      if (!msg) return;
      if (topic === "chat") return this.chatFns.forEach((fn) => fn(msg));
      this.receive(msg, participant?.identity);
    });
    r.registerTextStreamHandler(BIG_TOPIC, async (reader, info) => {
      const msg = parseJson(await reader.readAll());
      if (msg) this.receive(msg, info.identity);
    });
  }

  async connect() {
    this.attempt = (this.attempt || 0) + 1;
    try {
      // ?relay=1 sends everything through the relay (TURN) – to check a blocked network works
      const relayOnly = /[?&]relay=1\b/.test(window.location.search);
      await this.lk.connect(this.livekit.url, this.livekit.token, { autoSubscribe: false, ...(relayOnly ? { rtcConfig: { iceTransportPolicy: "relay" } } : {}) });
      this.attempt = 0;
      this.refresh();
      return true;
    } catch (e) {
      if (this.closed) return false;
      console.warn("[class] couldn't connect", e);
      if (this.attempt < 3) {
        await new Promise((ok) => setTimeout(ok, 2000 * this.attempt));
        return this.connect();
      }
      this.failed = true;
      this.emit();
      return false;
    }
  }

  onConnState() {
    this.emit();
  }

  onDisconnected(reason) {
    if (this.closed) return;
    if (reason === DisconnectReason.ROOM_DELETED) this.room = { ...(this.room || {}), status: "ended" };
    else if (reason === DisconnectReason.PARTICIPANT_REMOVED) this.removed = true;
    else if (reason !== DisconnectReason.CLIENT_INITIATED) {
      // Network gone for good: try again from the start
      this.reconnectLater();
    }
    this.refresh();
  }

  reconnectLater() {
    clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(async () => {
      if (this.closed || this.lk.state !== ConnectionState.Disconnected) return;
      await this.connect();
      if (this.lk.state === ConnectionState.Connected) await this.republish?.();
    }, 1500);
  }

  // ---- room state (from the API, via the meeting server) ----
  readRoom() {
    const meta = parseJson(this.lk.metadata || "") || null;
    if (this.room?.status === "ended") return this.room;
    if (!meta) return this.room;
    const host = this.hostParticipant(meta.hostId);
    const on = (src) => {
      const x = host?.getTrackPublication(src);
      return !!x && !x.isMuted;
    };
    return { ...meta, hostCam: on(Track.Source.Camera), hostMic: on(Track.Source.Microphone), screen: !!host?.getTrackPublication(Track.Source.ScreenShare) };
  }

  hostParticipant(hostId) {
    if (!hostId) return null;
    if (hostId === this.uid) return this.lk.localParticipant;
    return this.lk.remoteParticipants.get(hostId) || null;
  }

  allPeople() {
    const list = [...this.lk.remoteParticipants.values()].map(personOf);
    if (this.lk.localParticipant?.identity) list.push(personOf(this.lk.localParticipant));
    return list;
  }

  /** The same MediaStream object as long as the tracks in it don't change. */
  streamOf(key, ...tracks) {
    const list = tracks.filter(Boolean);
    const ids = list.map((t) => t.id).join(",");
    const hit = this.streamCache.get(key);
    if (hit && hit.ids === ids) return hit.stream;
    const stream = new MediaStream(list);
    this.streamCache.set(key, { ids, stream });
    if (hit) this.gen++;
    return stream;
  }

  remoteTrack(p, src) {
    const pub = p?.getTrackPublication(src);
    return pub?.isSubscribed && pub.track ? pub.track.mediaStreamTrack : null;
  }

  /** Subscribe to what this person should receive; everything else stays off.
   *  wanted(source) → false | true | "low" | "medium" | "high" (video quality). */
  subscribe(p, wanted) {
    const Q = { low: VideoQuality.LOW, medium: VideoQuality.MEDIUM, high: VideoQuality.HIGH };
    for (const pub of p.trackPublications.values()) {
      const want = wanted(pub.source);
      if (pub.isDesired !== !!want) pub.setSubscribed(!!want);
      if (want && pub.kind === Track.Kind.Video && Q[want] !== undefined && pub.videoQuality !== Q[want]) pub.setVideoQuality(Q[want]);
    }
  }

  // ---- data link ----
  async sendData(msg, identities) {
    if (this.lk.state !== ConnectionState.Connected) return false;
    const text = typeof msg === "string" ? msg : JSON.stringify(msg);
    try {
      if (text.length <= MAX_DATA) await this.lk.localParticipant.publishData(new TextEncoder().encode(text), { reliable: true, topic: "class", destinationIdentities: identities });
      else await this.lk.localParticipant.sendText(text, { topic: BIG_TOPIC, destinationIdentities: identities });
      return true;
    } catch {
      return false;
    }
  }

  onChat(fn) {
    this.chatFns.add(fn);
    return () => this.chatFns.delete(fn);
  }

  // ---- own camera / microphone (published as LiveKit tracks) ----
  localPub(src) {
    return this.lk.localParticipant.getTrackPublication(src);
  }

  async publish(track, source, opts = {}) {
    if (!track || this.lk.state !== ConnectionState.Connected) return null;
    const have = this.localPub(source);
    if (have?.track?.mediaStreamTrack === track) return have;
    if (have?.track) await this.lk.localParticipant.unpublishTrack(have.track, false).catch(() => {});
    return this.lk.localParticipant.publishTrack(track, { source, ...opts }).catch((e) => {
      console.warn("[class] couldn't send", source, e);
      return null;
    });
  }

  async unpublish(source) {
    const have = this.localPub(source);
    if (have?.track) await this.lk.localParticipant.unpublishTrack(have.track, false).catch(() => {});
  }

  /** Microphone on/off without a new track (shown as muted to the others). */
  async muteMic(track, on) {
    if (track) track.enabled = on;
    const pub = this.localPub(Track.Source.Microphone);
    if (pub?.track) await (on ? pub.track.unmute() : pub.track.mute()).catch(() => {});
  }

  close() {
    this.closed = true;
    clearTimeout(this.retryTimer);
    this.lk.disconnect().catch(() => {});
  }
}

// ============================================================
// TEACHER (host)
// ============================================================
export class HostEngine extends LkEngine {
  constructor(opts) {
    super(opts);
    this.peers = new Map(); // id → { id, state, gen, audio, video }
    this.speakers = [null, null];
    this.mic = null;
    this.cam = null;
    this.screen = null;
    this.screenAudio = null; // device sound shared with the screen
    this.canShareAudio = true;
    this.micOn = false;
    this.camOn = false;
    this.peerOpenFns = new Set();
    this.seenIn = new Set();
  }

  /** Start with the camera / microphone chosen on the pre-join screen. */
  async start({ mic, cam } = {}) {
    this.mic = mic || null;
    this.cam = cam || null;
    this.micOn = !!mic && mic.enabled !== false;
    this.camOn = !!cam;
    if (!(await this.connect())) {
      this.onError?.(new Error("Couldn't connect to the class server. Check your internet and try again."));
      return;
    }
    await this.republish();
  }

  async republish() {
    await this.publish(this.mic, Track.Source.Microphone);
    await this.muteMic(this.mic, this.micOn);
    if (this.camOn && this.cam) await this.publish(this.cam, Track.Source.Camera, { simulcast: true, videoEncoding: { maxBitrate: 700_000, maxFramerate: 24 } });
    if (this.screen) await this.publish(this.screen, Track.Source.ScreenShare, { simulcast: false });
    if (this.screenAudio) await this.publish(this.screenAudio, Track.Source.ScreenShareAudio, SCREEN_AUDIO);
    this.emit();
  }

  onReconnected() {
    this.republish();
  }

  refresh() {
    if (this.closed) return;
    this.room = this.readRoom();
    this.people = this.allPeople();
    this.speakers = (this.room?.speakers || [null, null]).map((s) => s?.uid || null);
    const ids = new Set();
    for (const p of this.lk.remoteParticipants.values()) {
      const person = personOf(p);
      if (person.status !== "in") continue;
      ids.add(p.identity);
      // The teacher hears everyone allowed to speak and sees every camera (small)
      this.subscribe(p, (src) => (src === Track.Source.Camera ? (this.speakers.includes(p.identity) ? "medium" : "low") : src === Track.Source.Microphone ? person.canSpeak : false));
      const lost = p.connectionQuality === "lost";
      this.peers.set(p.identity, {
        id: p.identity,
        state: lost ? "reconnecting" : "connected",
        gen: this.gen,
        audio: this.streamOf(`a:${p.identity}`, this.remoteTrack(p, Track.Source.Microphone)),
        video: this.streamOf(`v:${p.identity}`, this.remoteTrack(p, Track.Source.Camera)),
      });
    }
    for (const id of [...this.peers.keys()]) if (!ids.has(id)) this.peers.delete(id);
    // Newly in the class: send them the whiteboard (after their rights have arrived)
    for (const id of ids)
      if (!this.seenIn.has(id)) {
        this.seenIn.add(id);
        setTimeout(() => this.peerOpenFns.forEach((fn) => fn(id)), 900);
      }
    for (const id of [...this.seenIn]) if (!ids.has(id)) this.seenIn.delete(id);
    this.emit();
  }

  receive(msg, from) {
    if (!from) return;
    if (msg.t === "hello") {
      // A student (re)connected and asks for the current whiteboard
      this.peerOpenFns.forEach((fn) => fn(from));
      return;
    }
    this.deliver(msg, from);
  }

  inClassIds(except) {
    return [...this.peers.keys()].filter((id) => id !== except);
  }

  /** Send to every student (except one, e.g. the one who sent it). */
  broadcast(msg, except) {
    const to = this.inClassIds(except);
    if (to.length) this.sendData(msg, to);
  }
  sendTo(id, msg) {
    return this.sendData(msg, [id]);
  }
  /** Called when a student is ready for the whiteboard. */
  onPeerOpen(fn) {
    this.peerOpenFns.add(fn);
    return () => this.peerOpenFns.delete(fn);
  }

  /** Class options everyone sees (whiteboard open, students may draw, chat on). */
  setRoom(fields) {
    const keep = {};
    for (const k of ["board", "allowDraw", "chatOn"]) if (k in fields) keep[k] = !!fields[k];
    if (!Object.keys(keep).length) return Promise.resolve();
    return api.post(`/meetings/${this.mid}/live/state`, keep);
  }

  // ---- teacher's own camera / microphone / screen ----
  async setMic(on) {
    if (on && !this.mic) {
      this.mic = await getMic();
      await this.publish(this.mic, Track.Source.Microphone);
    }
    this.micOn = on;
    await this.muteMic(this.mic, on);
    this.refresh();
  }

  async setCam(on) {
    if (on && !this.cam) this.cam = await getCam(false);
    if (on && this.cam) await this.publish(this.cam, Track.Source.Camera, { simulcast: true, videoEncoding: { maxBitrate: 700_000, maxFramerate: 24 } });
    if (!on) {
      await this.unpublish(Track.Source.Camera);
      this.cam?.stop();
      this.cam = null;
    }
    this.camOn = on && !!this.cam;
    this.refresh();
  }

  /** Switch to another microphone / camera (Settings). */
  async switchDevice(kind, id) {
    saveDevice(kind, id);
    if (kind === "mic" && this.mic) {
      const next = await getMic(id);
      const old = this.mic;
      this.mic = next;
      await this.publish(next, Track.Source.Microphone);
      await this.muteMic(next, this.micOn);
      old.stop();
    } else if (kind === "cam" && this.cam) {
      const next = await getCam(false, id);
      const old = this.cam;
      this.cam = next;
      await this.publish(next, Track.Source.Camera, { simulcast: true, videoEncoding: { maxBitrate: 700_000, maxFramerate: 24 } });
      old.stop();
    }
    this.refresh();
  }

  /** Present the screen. withAudio: also send the device's sound (a YouTube video, etc.).
   *  The browser only gives sound for a tab (tick "Also share tab audio") or, on Windows /
   *  ChromeOS, the entire screen ("Also share system audio") – never for a single window.
   *  Returns { audio: true|false } – whether sound is actually being shared. */
  async setScreen(on, { withAudio = false } = {}) {
    if (on && !this.screen) {
      const video = { frameRate: { ideal: 15, max: 30 }, width: { max: 1920 }, height: { max: 1080 } };
      // Sound as it is: no echo cancelling / noise removal / volume levelling (made for voices, it spoils music)
      const audio = withAudio ? { echoCancellation: false, noiseSuppression: false, autoGainControl: false } : false;
      let s;
      try {
        s = await navigator.mediaDevices.getDisplayMedia({ video, audio, ...(withAudio ? { systemAudio: "include", windowAudio: "system", suppressLocalAudioPlayback: false } : {}) });
      } catch (e) {
        if (!withAudio || e?.name === "NotAllowedError") throw e;
        s = await navigator.mediaDevices.getDisplayMedia({ video, audio: false }); // a browser that can't share sound
      }
      const track = s.getVideoTracks()[0];
      // Moving pictures (a video) get smooth motion; a still page gets sharp text
      track.contentHint = withAudio ? "motion" : "detail";
      track.addEventListener("ended", () => this.setScreen(false));
      this.screen = track;
      this.screenAudio = s.getAudioTracks()[0] || null;
      await this.publish(track, Track.Source.ScreenShare, { simulcast: false, videoEncoding: withAudio ? { maxBitrate: 2_500_000, maxFramerate: 30 } : { maxBitrate: 1_500_000, maxFramerate: 15 } });
      if (this.screenAudio) await this.publish(this.screenAudio, Track.Source.ScreenShareAudio, SCREEN_AUDIO);
    } else if (!on && this.screen) {
      await this.unpublish(Track.Source.ScreenShare);
      await this.unpublish(Track.Source.ScreenShareAudio);
      this.screen.stop();
      this.screenAudio?.stop();
      this.screen = null;
      this.screenAudio = null;
    }
    this.refresh();
    return { audio: !!this.screenAudio };
  }

  // ---- who may speak (the API keeps the list and the rights) ----
  allowSpeak(id, on, video = false) {
    return api.post(`/meetings/${this.mid}/live/speak`, { userId: id, on: !!on, video: !!video });
  }
  lowerHand(id) {
    return api.post(`/meetings/${this.mid}/live/hand`, { userId: id, on: false });
  }
  lowerAllHands() {
    return api.post(`/meetings/${this.mid}/live/hand`, { all: true });
  }
  /** Stop every student from speaking. */
  muteAll() {
    return api.post(`/meetings/${this.mid}/live/speak`, { all: true, on: false });
  }

  close() {
    super.close();
    [this.mic, this.cam, this.screen, this.screenAudio].forEach((t) => t?.stop());
  }
}

// ============================================================
// STUDENT (and anyone else who joins: other teachers, admins, guests)
// ============================================================
export class ParticipantEngine extends LkEngine {
  constructor(opts) {
    super(opts);
    this.me = null;
    this.state = "waiting"; // waiting | connecting | connected | reconnecting | blocked
    this.streams = null;
    this.mic = null;
    this.cam = null;
    this.micOn = false;
    this.camOn = false;
    this.mediaError = null;
    this.wasIn = false;
  }

  /** Start; a camera turned on before joining keeps going. */
  start({ cam } = {}) {
    if (cam) {
      this.cam = cam;
      this.camOn = true;
    }
    this.state = "connecting";
    this.connect().then((ok) => {
      if (!ok) {
        this.state = "blocked";
        this.emit();
      }
    });
  }

  /** Send to the teacher's browser. */
  send(msg) {
    const hostId = this.room?.hostId;
    return hostId ? this.sendData(msg, [hostId]) : false;
  }

  onConnState() {
    const s = this.lk.state;
    if (s === ConnectionState.Reconnecting || s === ConnectionState.SignalReconnecting) this.state = "reconnecting";
    else if (s === ConnectionState.Connecting) this.state = this.state === "connected" ? "reconnecting" : "connecting";
    this.refresh();
  }

  onReconnected() {
    this.applySend();
    if (this.me?.status === "in") this.send({ t: "hello" });
  }

  inClass() {
    return this.me?.status === "in" && this.room?.status === "live";
  }

  refresh() {
    if (this.closed) return;
    this.room = this.readRoom();
    const prev = this.me;
    const local = this.lk.localParticipant;
    this.me = local?.identity ? personOf(local) : prev;
    if (this.removed) this.me = { ...(this.me || {}), status: "removed" };
    const me = this.me || {};
    // Permission to speak just given → switch the mic on (and the camera if asked)
    const rightsChanged = me.canSpeak !== prev?.canSpeak || me.canVideo !== prev?.canVideo || me.status !== prev?.status;
    if (me.canSpeak && !prev?.canSpeak) this.micOn = true;
    if (me.canVideo && !prev?.canVideo) this.camOn = true;
    if (!me.canSpeak) this.micOn = false;

    const inNow = this.inClass();
    this.people = inNow ? this.allPeople() : [];
    const speakers = (this.room?.speakers || [null, null]).map((s) => s?.uid || null);
    const hostId = this.room?.hostId;
    for (const p of this.lk.remoteParticipants.values()) {
      // Students receive the teacher (all of it) and the current speakers only
      const isHost = p.identity === hostId;
      const isSpeaker = speakers.includes(p.identity);
      this.subscribe(p, (src) => (!inNow ? false : isHost ? (src === Track.Source.Camera ? "high" : true) : isSpeaker ? (src === Track.Source.Camera ? "medium" : src === Track.Source.Microphone) : false));
    }
    const host = this.hostParticipant(hostId);
    const spk = speakers.map((id) => (id ? this.lk.remoteParticipants.get(id) : null));
    this.streams = inNow
      ? {
          teacherAudio: this.streamOf("ta", this.remoteTrack(host, Track.Source.Microphone)),
          teacherVideo: this.streamOf("tv", this.remoteTrack(host, Track.Source.Camera)),
          screen: this.streamOf("ts", this.remoteTrack(host, Track.Source.ScreenShare)),
          screenAudio: this.streamOf("tsa", this.remoteTrack(host, Track.Source.ScreenShareAudio)),
          speakers: speakers.map((_, i) => ({ audio: this.streamOf(`sa${i}`, this.remoteTrack(spk[i], Track.Source.Microphone)), video: this.streamOf(`sv${i}`, this.remoteTrack(spk[i], Track.Source.Camera)) })),
        }
      : null;

    const lkState = this.lk.state;
    if (this.state !== "blocked") {
      if (lkState === ConnectionState.Connected) this.state = inNow ? "connected" : "waiting";
      else if (lkState === ConnectionState.Disconnected && this.failed) this.state = "blocked";
    }
    // Just let in (or back in): ask the teacher for the whiteboard
    if (inNow && !this.wasIn && lkState === ConnectionState.Connected) this.send({ t: "hello" });
    this.wasIn = inNow;
    if (rightsChanged || this.sendPending) this.applySend();
    this.emit();
  }

  receive(msg, from) {
    // Only the teacher's browser (or the server) talks to students
    if (from && from !== this.room?.hostId) return;
    if (msg.t === "hello") return;
    if (msg.t === "link-open") return;
    this.deliver(msg, from);
  }

  retryNow() {
    this.state = "connecting";
    this.failed = false;
    this.attempt = 0;
    this.emit();
    this.connect().then(async (ok) => {
      if (!ok) this.state = "blocked";
      else await this.applySend();
      this.refresh();
    });
  }

  // The mic is sent only while the teacher allows it; the camera whenever it's on
  async applySend() {
    if (this.applying) {
      this.sendPending = true;
      return;
    }
    this.applying = true;
    this.sendPending = false;
    try {
      const me = this.me || {};
      const inNow = this.inClass();
      this.mediaError = null;
      try {
        if (me.canSpeak && !this.mic) this.mic = await getMic();
      } catch (e) {
        this.mediaError = mediaErrorText(e);
        this.micOn = false;
      }
      if (!me.canSpeak && this.mic) {
        await this.unpublish(Track.Source.Microphone);
        this.mic.stop();
        this.mic = null;
      }
      try {
        if (this.camOn && !this.cam) this.cam = await getCam(true);
      } catch (e) {
        this.mediaError = mediaErrorText(e);
        this.camOn = false;
      }
      if (!this.camOn && this.cam) {
        await this.unpublish(Track.Source.Camera);
        this.cam.stop();
        this.cam = null;
      }
      if (inNow && this.lk.state === ConnectionState.Connected) {
        // Who may receive what I send: the teacher always; everyone while I'm a speaker
        const speaking = (this.room?.speakers || []).some((s) => s?.uid === this.uid);
        const hostId = this.room?.hostId;
        this.lk.localParticipant.setTrackSubscriptionPermissions(speaking, speaking || !hostId ? [] : [{ participantIdentity: hostId, allowAll: true }]);
        if (this.mic) {
          await this.publish(this.mic, Track.Source.Microphone);
          await this.muteMic(this.mic, this.micOn);
        }
        if (this.cam) await this.publish(this.cam, Track.Source.Camera, { simulcast: false, videoEncoding: { maxBitrate: 200_000, maxFramerate: 15 } });
      }
    } finally {
      this.applying = false;
    }
    this.emit();
    if (this.sendPending) this.applySend();
  }

  async setMic(on) {
    this.micOn = on && !!this.me?.canSpeak;
    await this.applySend();
  }
  async setCam(on) {
    this.camOn = on;
    await this.applySend();
  }
  async switchDevice(kind, id) {
    saveDevice(kind, id);
    if (kind === "mic" && this.mic) {
      await this.unpublish(Track.Source.Microphone);
      this.mic.stop();
      this.mic = null;
    } else if (kind === "cam" && this.cam) {
      await this.unpublish(Track.Source.Camera);
      this.cam.stop();
      this.cam = null;
    }
    await this.applySend();
  }
  raiseHand(on) {
    return api.post(`/meetings/${this.mid}/live/hand`, { on: !!on });
  }

  close() {
    super.close();
    [this.mic, this.cam].forEach((t) => t?.stop());
  }
}

// ============================================================
// CHAT (sent through the API, delivered by the meeting server)
// ============================================================
export function watchChat(eng, mid, onMessages) {
  let list = [];
  let dead = false;
  const seen = new Set();
  const add = (m) => {
    if (!m?.id || seen.has(m.id)) return;
    seen.add(m.id);
    list = [...list, { ...m, at: m.at ? new Date(m.at) : null }].slice(-200);
    onMessages(list);
  };
  const off = eng.onChat(add);
  api
    .get(`/meetings/${mid}/live/chat`)
    .then((r) => {
      if (dead) return;
      (r.messages || []).forEach(add);
      onMessages(list);
    })
    .catch(() => onMessages(list));
  return () => {
    dead = true;
    off();
  };
}

export async function sendChat(eng, mid, text) {
  const r = await api.post(`/meetings/${mid}/live/chat`, { text: text.trim().slice(0, 500) });
  eng.chatFns.forEach((fn) => fn(r.message));
}
