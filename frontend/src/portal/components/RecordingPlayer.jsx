// ---- Class recording player ------------------------------------------------------------
// YouTube-style controls: play/pause, skip back/forward 10 s, speed 0.25×–2×, volume,
// picture-in-picture, full screen and keyboard shortcuts. The seek bar marks when
// students joined, and the list under the video shows who came (click to jump there).
//
// Recordings are repaired on the server so they have a length and can be skipped through.
// A recording still waiting for that (just finished, or a very long one) has no length in
// the file: the browser then shows a running clock and can't jump ahead. For those, we ask
// the browser to look for the end once (it reads the file and finds the real length),
// then go back to the start – after that the seek bar works.
import React, { useCallback, useEffect, useRef, useState } from "react";
import { Gauge, Maximize, Minimize, Pause, PictureInPicture2, Play, RotateCcw, RotateCw, Users, Volume2, VolumeX } from "lucide-react";

const SPEEDS = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2];
const SKIP = 10;

const clock = (s) => {
  if (!Number.isFinite(s) || s < 0) s = 0;
  s = Math.floor(s);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  const mm = h ? String(m).padStart(2, "0") : String(m);
  return `${h ? `${h}:` : ""}${mm}:${String(sec).padStart(2, "0")}`;
};
const mins = (s) => (s >= 3600 ? `${Math.floor(s / 3600)} h ${Math.round((s % 3600) / 60)} min` : s >= 60 ? `${Math.round(s / 60)} min` : `${s} s`);

const saved = (k, d) => {
  try {
    const v = Number(localStorage.getItem(k));
    return v ? v : d;
  } catch {
    return d;
  }
};
const save = (k, v) => {
  try {
    localStorage.setItem(k, String(v));
  } catch {
    /* private window */
  }
};

function CtlButton({ label, onClick, children, active, className = "" }) {
  return (
    <button type="button" aria-label={label} title={label} onClick={onClick} className={`h-9 w-9 shrink-0 place-items-center rounded-full text-white transition hover:bg-white/15 focus-visible:outline-2 focus-visible:outline-white ${className || "grid"} ${active ? "bg-white/15" : ""}`}>
      {children}
    </button>
  );
}

export function RecordingPlayer({ url, seekable, attendees = [], studentCount }) {
  const wrap = useRef(null);
  const ref = useRef(null);
  const hideTimer = useRef(null);
  const [finding, setFinding] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [time, setTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [buffered, setBuffered] = useState(0);
  const [rate, setRate] = useState(() => saved("silora.rec.speed", 1));
  const [volume, setVolume] = useState(() => saved("silora.rec.volume", 1));
  const [muted, setMuted] = useState(false);
  const [full, setFull] = useState(false);
  const [speedMenu, setSpeedMenu] = useState(false);
  const [showUi, setShowUi] = useState(true);
  const [flash, setFlash] = useState(null); // short on-video hint: "+10 s", "1.5×" …
  const [hover, setHover] = useState(null); // {x, t} over the seek bar

  const v = () => ref.current;
  const hint = (text) => {
    setFlash({ text, k: Date.now() });
  };
  useEffect(() => {
    if (!flash) return;
    const t = setTimeout(() => setFlash(null), 700);
    return () => clearTimeout(t);
  }, [flash]);

  const poke = useCallback(() => {
    setShowUi(true);
    clearTimeout(hideTimer.current);
    hideTimer.current = setTimeout(() => setShowUi(false), 2500);
  }, []);
  useEffect(() => () => clearTimeout(hideTimer.current), []);

  const onMeta = () => {
    const el = v();
    if (!el) return;
    el.playbackRate = rate;
    el.volume = volume;
    if (Number.isFinite(el.duration)) return setDuration(el.duration);
    setFinding(true);
    const back = () => {
      el.removeEventListener("durationchange", back);
      if (!Number.isFinite(el.duration)) return;
      el.currentTime = 0;
      setDuration(el.duration);
      setFinding(false);
    };
    el.addEventListener("durationchange", back);
    el.currentTime = 1e101; // jump far past the end: the browser works out the real length
  };

  const toggle = useCallback(() => {
    const el = v();
    if (!el) return;
    if (el.paused) el.play().catch(() => {});
    else el.pause();
  }, []);
  const seekTo = useCallback((t) => {
    const el = v();
    if (!el) return;
    const max = Number.isFinite(el.duration) ? el.duration : t;
    el.currentTime = Math.max(0, Math.min(max, t));
    setTime(el.currentTime);
  }, []);
  const skip = useCallback(
    (d) => {
      const el = v();
      if (!el) return;
      seekTo(el.currentTime + d);
      hint(`${d > 0 ? "+" : "−"}${Math.abs(d)} s`);
    },
    [seekTo]
  );
  const setSpeed = useCallback((r) => {
    const el = v();
    if (el) el.playbackRate = r;
    setRate(r);
    save("silora.rec.speed", r);
    setSpeedMenu(false);
    hint(`${r}×`);
  }, []);
  const setVol = (x) => {
    const el = v();
    const val = Math.max(0, Math.min(1, x));
    if (el) {
      el.volume = val;
      el.muted = val === 0;
    }
    setVolume(val);
    setMuted(val === 0);
    save("silora.rec.volume", val || 1);
  };
  const toggleMute = useCallback(() => {
    const el = v();
    if (!el) return;
    el.muted = !el.muted;
    setMuted(el.muted);
    hint(el.muted ? "Muted" : "Sound on");
  }, []);
  const toggleFull = useCallback(() => {
    if (document.fullscreenElement) document.exitFullscreen?.().catch(() => {});
    else wrap.current?.requestFullscreen?.().catch(() => {});
  }, []);
  const pip = async () => {
    try {
      if (document.pictureInPictureElement) await document.exitPictureInPicture();
      else await v()?.requestPictureInPicture();
    } catch {
      /* not supported */
    }
  };
  useEffect(() => {
    const on = () => setFull(document.fullscreenElement === wrap.current);
    document.addEventListener("fullscreenchange", on);
    return () => document.removeEventListener("fullscreenchange", on);
  }, []);

  // Keyboard shortcuts (same keys as YouTube) while the player has focus
  const onKey = (e) => {
    if (e.target.closest?.("input,select,textarea") && e.key !== " ") return;
    const el = v();
    if (!el) return;
    const k = e.key;
    const map = {
      " ": toggle,
      k: toggle,
      K: toggle,
      ArrowLeft: () => skip(-5),
      ArrowRight: () => skip(5),
      j: () => skip(-SKIP),
      J: () => skip(-SKIP),
      l: () => skip(SKIP),
      L: () => skip(SKIP),
      ArrowUp: () => setVol(el.volume + 0.1),
      ArrowDown: () => setVol(el.volume - 0.1),
      m: toggleMute,
      M: toggleMute,
      f: toggleFull,
      F: toggleFull,
      ">": () => setSpeed(SPEEDS[Math.min(SPEEDS.length - 1, SPEEDS.indexOf(rate) + 1)] || 1),
      "<": () => setSpeed(SPEEDS[Math.max(0, SPEEDS.indexOf(rate) - 1)] || 1),
      Home: () => seekTo(0),
      End: () => seekTo(duration),
    };
    if (/^[0-9]$/.test(k) && duration) map[k] = () => seekTo((Number(k) / 10) * duration);
    if (map[k]) {
      e.preventDefault();
      map[k]();
      poke();
    }
  };

  // Double-click / double-tap on the left or right third skips like YouTube
  const lastTap = useRef(0);
  const onSurface = (e) => {
    const now = Date.now();
    const box = e.currentTarget.getBoundingClientRect();
    const x = (e.clientX - box.left) / box.width;
    if (now - lastTap.current < 300) {
      lastTap.current = 0;
      if (x < 1 / 3) skip(-SKIP);
      else if (x > 2 / 3) skip(SKIP);
      else toggleFull();
      return;
    }
    lastTap.current = now;
    setTimeout(() => {
      if (lastTap.current === now) toggle();
    }, 250);
  };

  const pct = (t) => (duration ? `${Math.min(100, (t / duration) * 100)}%` : "0%");
  const barTime = (e) => {
    const box = e.currentTarget.getBoundingClientRect();
    const x = Math.max(0, Math.min(box.width, e.clientX - box.left));
    return { x, t: duration ? (x / box.width) * duration : 0 };
  };
  const dragging = useRef(false);
  const onBarDown = (e) => {
    if (!duration) return;
    dragging.current = true;
    e.currentTarget.setPointerCapture?.(e.pointerId);
    seekTo(barTime(e).t);
  };
  const onBarMove = (e) => {
    const b = barTime(e);
    setHover(b);
    if (dragging.current) seekTo(b.t);
  };
  const joins = attendees.flatMap((a) => a.visits.map((x) => ({ at: x.joinedAtSec, name: a.name })));
  const students = studentCount ?? attendees.filter((a) => a.role === "student").length;

  return (
    <div>
      <div
        ref={wrap}
        tabIndex={0}
        onKeyDown={onKey}
        onMouseMove={poke}
        onMouseLeave={() => playing && setShowUi(false)}
        className={`group relative overflow-hidden bg-black outline-none focus-visible:ring-2 focus-visible:ring-brand ${full ? "h-full w-full" : "aspect-video w-full rounded-xl"} ${!showUi && playing ? "cursor-none" : ""}`}
        aria-label="Recording player. Space to play or pause, J and L to skip 10 seconds, arrows to skip 5 seconds, F for full screen."
      >
        <video
          ref={ref}
          src={url}
          autoPlay
          playsInline
          preload="metadata"
          onLoadedMetadata={onMeta}
          onDurationChange={(e) => Number.isFinite(e.currentTarget.duration) && !finding && setDuration(e.currentTarget.duration)}
          onTimeUpdate={(e) => !finding && setTime(e.currentTarget.currentTime)}
          onProgress={(e) => {
            const b = e.currentTarget.buffered;
            if (b.length) setBuffered(b.end(b.length - 1));
          }}
          onPlay={() => {
            setPlaying(true);
            poke();
          }}
          onPause={() => {
            setPlaying(false);
            setShowUi(true);
          }}
          onRateChange={(e) => setRate(e.currentTarget.playbackRate)}
          onVolumeChange={(e) => setMuted(e.currentTarget.muted)}
          className="h-full w-full object-contain"
        />
        {/* Click to play/pause, double-click sides to skip */}
        <div className="absolute inset-0" onClick={onSurface} aria-hidden="true" />

        {flash && (
          <div key={flash.k} className="pointer-events-none absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 rounded-full bg-black/60 px-4 py-2 text-sm font-semibold text-white">
            {flash.text}
          </div>
        )}
        {finding && <div className="pointer-events-none absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 rounded-lg bg-black/60 px-3 py-2 text-sm text-white">Getting the recording ready…</div>}

        {/* Controls */}
        <div className={`absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/80 via-black/40 to-transparent px-3 pb-2 pt-10 transition-opacity duration-200 ${showUi || !playing ? "opacity-100" : "pointer-events-none opacity-0"}`}>
          {/* Seek bar */}
          <div
            className="relative h-4 cursor-pointer touch-none"
            onPointerDown={onBarDown}
            onPointerMove={onBarMove}
            onPointerUp={() => (dragging.current = false)}
            onPointerLeave={() => setHover(null)}
            role="slider"
            aria-label="Seek"
            aria-valuemin={0}
            aria-valuemax={Math.round(duration)}
            aria-valuenow={Math.round(time)}
            aria-valuetext={`${clock(time)} of ${clock(duration)}`}
          >
            <div className="absolute inset-x-0 top-1/2 h-1 -translate-y-1/2 rounded-full bg-white/25 transition-[height] group-hover:h-1.5">
              <div className="absolute inset-y-0 left-0 rounded-full bg-white/35" style={{ width: pct(buffered) }} />
              <div className="absolute inset-y-0 left-0 rounded-full bg-red-600" style={{ width: pct(time) }} />
              {duration > 0 &&
                joins.map((j, i) => (
                  <span key={i} className="absolute top-1/2 h-2.5 w-1 -translate-y-1/2 rounded-sm bg-emerald-400" style={{ left: pct(j.at) }} title={`${j.name} joined · ${clock(j.at)}`} />
                ))}
            </div>
            <div className="absolute top-1/2 h-3.5 w-3.5 -translate-x-1/2 -translate-y-1/2 scale-0 rounded-full bg-red-600 transition group-hover:scale-100" style={{ left: pct(time) }} />
            {hover && duration > 0 && (
              <div className="pointer-events-none absolute -top-8 -translate-x-1/2 rounded bg-black/80 px-2 py-0.5 text-xs text-white" style={{ left: hover.x }}>
                {clock(hover.t)}
              </div>
            )}
          </div>

          <div className="mt-1 flex items-center gap-1 text-white">
            <CtlButton label={playing ? "Pause (k)" : "Play (k)"} onClick={toggle}>
              {playing ? <Pause className="h-5 w-5" fill="currentColor" /> : <Play className="h-5 w-5" fill="currentColor" />}
            </CtlButton>
            <CtlButton label={`Back ${SKIP} seconds (j)`} onClick={() => skip(-SKIP)}>
              <span className="relative grid place-items-center">
                <RotateCcw className="h-5 w-5" />
                <span className="absolute text-[8px] font-bold">{SKIP}</span>
              </span>
            </CtlButton>
            <CtlButton label={`Forward ${SKIP} seconds (l)`} onClick={() => skip(SKIP)}>
              <span className="relative grid place-items-center">
                <RotateCw className="h-5 w-5" />
                <span className="absolute text-[8px] font-bold">{SKIP}</span>
              </span>
            </CtlButton>
            <div className="group/vol flex items-center">
              <CtlButton label={muted ? "Unmute (m)" : "Mute (m)"} onClick={toggleMute}>
                {muted || volume === 0 ? <VolumeX className="h-5 w-5" /> : <Volume2 className="h-5 w-5" />}
              </CtlButton>
              <input
                type="range"
                min={0}
                max={1}
                step={0.05}
                value={muted ? 0 : volume}
                onChange={(e) => setVol(Number(e.target.value))}
                aria-label="Volume"
                className="hidden w-0 opacity-0 accent-white transition-all group-hover/vol:w-20 group-hover/vol:opacity-100 group-focus-within/vol:w-20 group-focus-within/vol:opacity-100 sm:block"
              />
            </div>
            <span className="ml-1 whitespace-nowrap text-xs tabular-nums sm:text-sm">
              {clock(time)} <span className="text-white/60">/ {clock(duration)}</span>
            </span>
            <div className="flex-1" />
            <div className="relative">
              <button
                type="button"
                onClick={() => setSpeedMenu((x) => !x)}
                aria-haspopup="menu"
                aria-expanded={speedMenu}
                title="Playback speed (< >)"
                className="flex h-9 items-center gap-1 rounded-full px-2.5 text-sm font-semibold text-white hover:bg-white/15"
              >
                <Gauge className="h-4 w-4" />
                {rate}×
              </button>
              {speedMenu && (
                <div role="menu" className="absolute bottom-11 right-0 z-10 w-32 overflow-hidden rounded-lg bg-black/90 py-1 text-sm text-white shadow-lg">
                  <p className="px-3 py-1 text-xs text-white/60">Speed</p>
                  {SPEEDS.map((s) => (
                    <button key={s} role="menuitemradio" aria-checked={s === rate} type="button" onClick={() => setSpeed(s)} className={`block w-full px-3 py-1.5 text-left hover:bg-white/15 ${s === rate ? "font-semibold text-red-400" : ""}`}>
                      {s === 1 ? "Normal" : `${s}×`}
                    </button>
                  ))}
                </div>
              )}
            </div>
            {typeof document !== "undefined" && document.pictureInPictureEnabled && (
              <CtlButton label="Picture in picture" onClick={pip} className="hidden sm:grid">
                <PictureInPicture2 className="h-5 w-5" />
              </CtlButton>
            )}
            <CtlButton label={full ? "Exit full screen (f)" : "Full screen (f)"} onClick={toggleFull}>
              {full ? <Minimize className="h-5 w-5" /> : <Maximize className="h-5 w-5" />}
            </CtlButton>
          </div>
        </div>
      </div>

      <p className="mt-2 text-xs text-muted">
        {finding
          ? "Getting the recording ready to skip through…"
          : seekable === false
            ? "This recording is still being prepared – skipping ahead may be slow. If it is, download it and play it on your device."
            : "Shortcuts: Space play/pause · J / L skip 10 s · ← / → skip 5 s · < / > speed · F full screen. Double-click the left or right side to skip."}
      </p>

      {/* Who came to the class */}
      <div className="mt-4 rounded-xl border border-line p-3">
        <p className="flex items-center gap-2 text-sm font-semibold text-navy">
          <Users className="h-4 w-4" />
          {students === 1 ? "1 student attended" : `${students} students attended`}
          {attendees.length > students && <span className="font-normal text-muted">· {attendees.length - students} other{attendees.length - students === 1 ? "" : "s"}</span>}
        </p>
        {attendees.length ? (
          <ul className="mt-2 divide-y divide-line">
            {attendees.map((a, i) => (
              <li key={i} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2 text-sm">
                <span className="min-w-[9rem] flex-1 truncate font-medium text-slate-700">
                  {a.name}
                  {a.role !== "student" && <span className="ml-2 rounded bg-slate-100 px-1.5 py-0.5 text-xs capitalize text-slate-600">{a.role}</span>}
                </span>
                <span className="flex flex-wrap gap-1.5">
                  {a.visits.map((x, j) => (
                    <button key={j} type="button" onClick={() => seekTo(x.joinedAtSec)} title="Jump to when they joined" className="rounded-full border border-line px-2 py-0.5 text-xs text-slate-600 hover:border-brand hover:text-navy">
                      {clock(x.joinedAtSec)} – {clock(x.leftAtSec)}
                    </button>
                  ))}
                </span>
                <span className="ml-auto w-16 text-right text-xs text-muted">{mins(a.totalSec)}</span>
              </li>
            ))}
          </ul>
        ) : (
          <p className="mt-1 text-xs text-muted">No students joined while this recording was running.</p>
        )}
      </div>
    </div>
  );
}
