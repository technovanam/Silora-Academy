// ---- Storage overview (admins): provider, usage and how the space is shared ------------
// Recordings get a fixed share (1 GB by default); everything left is for learning materials,
// which are never deleted automatically. Numbers come from the files really in the bucket.
// Documents and images are kept encrypted in the database instead, with their own limit.
import React from "react";
import { FolderOpen, HardDrive, RefreshCw, Video, Files, Lock } from "lucide-react";
import { api } from "../lib/api.js";
import { fmtSize, plural } from "../lib/format.js";
import { Card, CardTitle, ErrorBox, IconButton, Progress, cx, useAsync } from "../ui/index.jsx";

const size = (b) => fmtSize(b) || "0 MB";

function Row({ icon: Icon, label, used, cap, note, tone }) {
  const pct = cap ? Math.min(100, (used / cap) * 100) : 0;
  return (
    <div>
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <span className="flex items-center gap-2 text-sm font-semibold text-navy">
          <Icon className="h-4 w-4" /> {label}
        </span>
        <span className={cx("text-sm", pct >= 90 ? "font-semibold text-rose-700" : "text-slate-600")}>
          {size(used)}
          {cap ? <span className="text-muted"> of {size(cap)}</span> : null}
        </span>
      </div>
      {cap ? <Progress className="mt-1.5" value={pct} tone={pct >= 90 ? "red" : tone} /> : null}
      {note && <p className="mt-1 text-xs text-muted">{note}</p>}
    </div>
  );
}

export function StorageOverview({ className }) {
  const { data, error, reload, loading } = useAsync(() => api.get("/admin/storage"), []);
  const refresh = () => reload(true);
  if (error) return <ErrorBox error={error} onRetry={reload} />;
  return (
    <Card className={className}>
      <CardTitle
        icon={HardDrive}
        title="Storage"
        subtitle={data ? `${data.provider.provider}${data.provider.location ? ` · ${data.provider.location}` : ""}${data.provider.bucket ? ` · ${data.provider.bucket}` : ""}` : "Loading…"}
        action={<IconButton icon={RefreshCw} label="Refresh" onClick={() => api.get("/admin/storage", { fresh: 1 }).then(refresh).catch(refresh)} disabled={loading} />}
      />
      {data && (
        <div className="space-y-4">
          <Row icon={Video} label="Class recordings" used={data.recordings.usedBytes} cap={data.recordings.capBytes} tone="brand" note={`Limit ${size(data.recordings.capBytes)} – no new recording starts once it's full. Each recording is deleted ${plural(data.recordings.retentionDays, "day")} after its class.`} />
          <Row icon={FolderOpen} label="Video & audio materials" used={data.materials.usedBytes} cap={data.materials.capBytes} tone="green" note="All the remaining space. Materials are kept until a teacher or admin deletes them – never automatically." />
          <Row icon={Files} label="Other files" used={data.other.usedBytes} note={`Backups and video/audio sent in messages (${plural(data.other.files, "file")}).`} />
          <div className="flex flex-wrap items-baseline justify-between gap-2 border-t border-line pt-3 text-sm">
            <span className="font-semibold text-navy">Total used</span>
            <span className="text-slate-600">
              {size(data.usedBytes)} <span className="text-muted">of {size(data.totalBytes)} planned</span>
            </span>
          </div>
          {data.database && (
            <div className="border-t border-line pt-3">
              <Row icon={Lock} label="Documents & images (database, encrypted)" used={data.database.usedBytes} cap={data.database.capBytes} tone="green" note={`PDFs, Office files, pictures, text and ZIP files – from materials, messages and payment proofs (${plural(data.database.files, "file")}). Stored encrypted in the database, not in the bucket.`} />
            </div>
          )}
          <p className="text-xs text-muted">The bucket's no-cost allowance is 5 GB; Firebase bills storage beyond it instead of blocking uploads, so these limits keep the portal inside it.</p>
        </div>
      )}
    </Card>
  );
}
