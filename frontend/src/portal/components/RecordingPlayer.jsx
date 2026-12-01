// ---- Class recording player ------------------------------------------------------------
// Recordings are repaired on the server so they have a length and can be skipped through.
// A recording still waiting for that (just finished, or a very long one) has no length in
// the file: the browser then shows a running clock and can't jump ahead. For those, we ask
// the browser to look for the end once (it reads the file and finds the real length),
// then go back to the start – after that the seek bar works.
import React, { useRef, useState } from "react";

export function RecordingPlayer({ url, seekable }) {
  const ref = useRef(null);
  const [finding, setFinding] = useState(false);
  const onMeta = () => {
    const v = ref.current;
    if (!v || Number.isFinite(v.duration)) return;
    setFinding(true);
    const back = () => {
      v.removeEventListener("durationchange", back);
      if (!Number.isFinite(v.duration)) return;
      v.currentTime = 0;
      setFinding(false);
    };
    v.addEventListener("durationchange", back);
    v.currentTime = 1e101; // jump far past the end: the browser works out the real length
  };
  return (
    <div>
      <video ref={ref} src={url} controls autoPlay playsInline preload="metadata" onLoadedMetadata={onMeta} className="aspect-video w-full rounded-xl bg-black" />
      <p className="mt-2 text-xs text-muted">
        {finding ? "Getting the recording ready to skip through…" : seekable === false ? "This recording is still being prepared – skipping ahead may be slow. If it is, download it and play it on your device." : "Use the bar to skip to any point. You can also download the recording."}
      </p>
    </div>
  );
}
