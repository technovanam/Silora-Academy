// ============================================================
// Live class: video / sound elements, speaking detection, devices.
// ============================================================
import React, { useEffect, useMemo, useRef, useState } from "react";
import { Volume2 } from "lucide-react";
import { listDevices, savedDevices, saveDevice } from "../../lib/live.js";
import { Button, Dialog, Field, Select, cx } from "../../ui/index.jsx";

export function VideoView({ stream, track, mirror, className, fit = "cover" }) {
  const ref = useRef(null);
  const src = useMemo(() => stream || (track ? new MediaStream([track]) : null), [stream, track]);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.srcObject = src;
    if (src) el.play().catch(() => {});
  }, [src]);
  return <video ref={ref} autoPlay playsInline muted className={cx("h-full w-full", fit === "contain" ? "object-contain" : "object-cover", mirror && "-scale-x-100", className)} />;
}

// Sound from the class. Browsers may block it until the page is tapped once.
export function AudioOut({ stream }) {
  const ref = useRef(null);
  useEffect(() => {
    const el = ref.current;
    if (!el || !stream) return;
    el.srcObject = stream;
    const sink = savedDevices().speaker;
    if (sink && el.setSinkId) el.setSinkId(sink).catch(() => {});
    // Only a blocked autoplay needs a tap; other errors (a new stream arriving) don't
    const start = () => el.play().catch((e) => e?.name === "NotAllowedError" && window.dispatchEvent(new Event("live:sound-blocked")));
    start();
    // Sound that arrives later (the teacher shares a video with sound): make sure it really plays
    const again = setTimeout(() => {
      if (el.paused && stream.getAudioTracks().length) start();
    }, 1500);
    const onTrack = () => el.paused && start();
    stream.addEventListener?.("addtrack", onTrack);
    return () => {
      clearTimeout(again);
      stream.removeEventListener?.("addtrack", onTrack);
    };
  }, [stream]);
  return <audio ref={ref} autoPlay data-live-audio="" className="hidden" />;
}

export function SoundUnlock() {
  const [blocked, setBlocked] = useState(false);
  useEffect(() => {
    const on = () => setBlocked(true);
    window.addEventListener("live:sound-blocked", on);
    // Phones only let sound start from a tap: every tap in the class restarts any class sound
    // that isn't playing (e.g. a video the teacher shared after the student joined)
    const resume = () =>
      document.querySelectorAll("audio[data-live-audio]").forEach((a) => {
        if (a.paused && a.srcObject?.getAudioTracks?.().length) a.play().catch(() => {});
      });
    document.addEventListener("pointerdown", resume, true);
    document.addEventListener("keydown", resume, true);
    return () => {
      window.removeEventListener("live:sound-blocked", on);
      document.removeEventListener("pointerdown", resume, true);
      document.removeEventListener("keydown", resume, true);
    };
  }, []);
  if (!blocked) return null;
  return (
    <button
      onClick={() => {
        document.querySelectorAll("audio[data-live-audio]").forEach((a) => a.play().catch(() => {}));
        setBlocked(false);
      }}
      className="absolute left-1/2 top-4 z-30 inline-flex -translate-x-1/2 items-center gap-2 rounded-full bg-[#8ab4f8] px-5 py-2.5 text-sm font-semibold text-[#202124] shadow-lg"
    >
      <Volume2 className="h-4 w-4" /> Tap to turn on sound
    </button>
  );
}

// ---- Teacher: "presenting, with sound" + a live meter of the shared sound -------
// If nothing is heard for a while, say so – the teacher can then fix it (start the video,
// or share again and tick "Also share tab audio") instead of the students missing out.
export function PresentingBadge({ track }) {
  const [level, setLevel] = useState(0);
  const [quiet, setQuiet] = useState(0);
  useEffect(() => {
    if (!track) return;
    let ac;
    try {
      ac = new AudioContext();
    } catch {
      return;
    }
    const an = ac.createAnalyser();
    an.fftSize = 1024;
    const src = ac.createMediaStreamSource(new MediaStream([track]));
    src.connect(an);
    const buf = new Float32Array(an.fftSize);
    let silent = 0;
    const t = setInterval(() => {
      if (ac.state === "suspended") ac.resume().catch(() => {});
      an.getFloatTimeDomainData(buf);
      const rms = Math.sqrt(buf.reduce((n, x) => n + x * x, 0) / buf.length);
      silent = rms < 0.003 ? silent + 0.5 : 0;
      setLevel(rms);
      setQuiet(silent);
    }, 500);
    return () => {
      clearInterval(t);
      src.disconnect();
      ac.close().catch(() => {});
    };
  }, [track]);
  const base = "rounded-full bg-[#3c4043]/95 px-3 py-1.5 text-xs font-medium shadow";
  if (!track) return <span className={base}>You are presenting to everyone</span>;
  const bars = [0.004, 0.02, 0.06, 0.15].map((th, i) => <span key={i} className={cx("w-1 rounded-sm transition-all", level > th ? "bg-[#81c995]" : "bg-white/25")} style={{ height: 4 + i * 3 }} />);
  return (
    <span className={cx(base, "inline-flex items-center gap-2", quiet >= 8 && "bg-[#5c3a00]/95")} data-testid="presenting-sound">
      <span>You are presenting to everyone, with sound</span>
      <span className="inline-flex items-end gap-0.5" aria-hidden="true">{bars}</span>
      {quiet >= 8 && <span className="text-[#fdd663]">No sound yet – play the video in the shared tab</span>}
    </span>
  );
}

// ---- Who is talking (a shared audio analyser, checked a few times a second) ----
let ac;
const audioCtx = () => {
  if (!ac) {
    try {
      ac = new AudioContext();
    } catch {
      return null;
    }
  }
  if (ac.state === "suspended") ac.resume().catch(() => {});
  return ac;
};

/** true while there is sound on this track / stream. */
export function useSpeaking(source, enabled = true) {
  const [on, setOn] = useState(false);
  const track = source ? (source instanceof MediaStream ? source.getAudioTracks()[0] : source) : null;
  useEffect(() => {
    if (!enabled || !track || track.readyState === "ended") {
      setOn(false);
      return;
    }
    const ctx = audioCtx();
    if (!ctx) return;
    let node, an, t;
    try {
      node = ctx.createMediaStreamSource(new MediaStream([track]));
      an = ctx.createAnalyser();
      an.fftSize = 512;
      node.connect(an);
    } catch {
      return;
    }
    const buf = new Uint8Array(an.fftSize);
    let quiet = 0;
    t = setInterval(() => {
      if (!track.enabled) return setOn(false);
      an.getByteTimeDomainData(buf);
      let sum = 0;
      for (let i = 0; i < buf.length; i++) sum += (buf[i] - 128) ** 2;
      const level = Math.sqrt(sum / buf.length);
      if (level > 6) {
        quiet = 0;
        setOn(true);
      } else if (++quiet > 4) setOn(false);
    }, 150);
    return () => {
      clearInterval(t);
      node.disconnect();
    };
  }, [track, enabled]);
  return on;
}

// ---- Settings: microphone, speaker, camera ----
export function useDevices(open) {
  const [devs, setDevs] = useState({ mics: [], cams: [], speakers: [] });
  useEffect(() => {
    if (!open) return;
    let dead = false;
    const load = () => listDevices().then((d) => !dead && setDevs(d));
    load();
    navigator.mediaDevices?.addEventListener?.("devicechange", load);
    return () => {
      dead = true;
      navigator.mediaDevices?.removeEventListener?.("devicechange", load);
    };
  }, [open]);
  return devs;
}

export function currentId(track, kind, list) {
  const id = track?.getSettings?.().deviceId || savedDevices()[kind];
  return list.some((d) => d.id === id) ? id : list[0]?.id || "";
}

export function SettingsDialog({ open, onClose, micTrack, camTrack, onSwitch }) {
  const d = useDevices(open);
  const [speaker, setSpeaker] = useState(savedDevices().speaker || "");
  const canSink = typeof HTMLMediaElement !== "undefined" && "setSinkId" in HTMLMediaElement.prototype;
  const pickSpeaker = (id) => {
    setSpeaker(id);
    saveDevice("speaker", id);
    document.querySelectorAll("audio[data-live-audio]").forEach((a) => a.setSinkId?.(id).catch(() => {}));
  };
  const opts = (list) => list.map((x) => ({ value: x.id, label: x.label }));
  return (
    <Dialog open={open} onClose={onClose} title="Settings" subtitle="Choose your microphone, speaker and camera" footer={<Button onClick={onClose}>Done</Button>}>
      <div className="space-y-4">
        <Field label="Microphone">
          <Select value={currentId(micTrack, "mic", d.mics)} onChange={(v) => onSwitch("mic", v)} options={opts(d.mics)} emptyText="No microphone found" />
        </Field>
        {canSink && (
          <Field label="Speaker">
            <Select value={d.speakers.some((x) => x.id === speaker) ? speaker : d.speakers[0]?.id || ""} onChange={pickSpeaker} options={opts(d.speakers)} emptyText="Default speaker" />
          </Field>
        )}
        <Field label="Camera">
          <Select value={currentId(camTrack, "cam", d.cams)} onChange={(v) => onSwitch("cam", v)} options={opts(d.cams)} emptyText="No camera found" />
        </Field>
        <p className="text-xs text-muted">Your choice is remembered on this device.</p>
      </div>
    </Dialog>
  );
}
