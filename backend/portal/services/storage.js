// ============================================================================
// STORAGE BUDGET – how the Firebase Storage bucket is shared out.
//
// Provider: Firebase Storage (a Google Cloud Storage bucket). The portal plans for
// STORAGE_TOTAL_GB (default 5 GB = the bucket's no-cost allowance; the provider bills
// beyond it rather than blocking, so these limits are the portal's own):
//   • class recordings   – at most RECORDING_STORAGE_CAP_GB (default 1 GB)
//   • other files        – fee/payment proofs, chat files, backups (measured, not capped)
//   • learning materials – everything that remains: total − recordings cap − other files
// Documents and images (PDF, Office, pictures, text, ZIP) are NOT in the bucket: they are kept
// encrypted in the database (services/dbFiles.js) with their own limit, DB_FILES_CAP_GB.
// Only video and audio go to the bucket.
// Usage is measured from the files really in the bucket (cached for a minute).
// Materials are never deleted automatically – only when a teacher/admin deletes one.
// ============================================================================
import config from "../config.js";
import { bucket } from "../firebase.js";
import { fail } from "../util.js";
import { dbFilesUsage } from "./dbFiles.js";
import { storesInDatabase } from "./files.js";

export const GB = 1024 ** 3;
const AREAS = { recordings: "recordings/", materials: "materials/" };
let cache = { at: 0, value: null };
let bucketInfo = null;

const fmtGb = (b) => (b >= GB ? `${(b / GB).toFixed(2).replace(/\.?0+$/, "")} GB` : `${Math.round(b / 1048576)} MB`);

async function measure() {
  const used = { recordings: 0, materials: 0, other: 0 };
  const count = { recordings: 0, materials: 0, other: 0 };
  let pageToken;
  do {
    const [files, next] = await bucket.getFiles({ autoPaginate: false, maxResults: 1000, pageToken });
    for (const f of files) {
      const area = Object.keys(AREAS).find((k) => f.name.startsWith(AREAS[k])) || "other";
      used[area] += Number(f.metadata?.size || 0);
      count[area]++;
    }
    pageToken = next?.pageToken;
  } while (pageToken);
  return { used, count };
}

/** Current usage and limits. `fresh` skips the one-minute cache (after an upload/delete). */
export async function storageUsage({ fresh = false } = {}) {
  if (!fresh && cache.value && Date.now() - cache.at < 60000) return cache.value;
  const [{ used, count }, database] = await Promise.all([measure(), dbFilesUsage()]);
  const total = config.storageTotalGb * GB;
  const recordingsCap = Math.min(config.recordingStorageCapGb * GB, total);
  const materialsCap = Math.max(0, total - recordingsCap - used.other);
  const value = {
    totalBytes: total,
    usedBytes: used.recordings + used.materials + used.other,
    recordings: { usedBytes: used.recordings, capBytes: recordingsCap, files: count.recordings, retentionDays: config.recordingRetentionDays },
    materials: { usedBytes: used.materials, capBytes: materialsCap, files: count.materials, autoDelete: false },
    other: { usedBytes: used.other, files: count.other },
    database,
    measuredAt: new Date().toISOString(),
  };
  cache = { at: Date.now(), value };
  return value;
}
export const clearStorageCache = () => (cache = { at: 0, value: null });

/** Provider details for the admin page (bucket name, region, storage class). */
export async function storageProvider() {
  if (!bucketInfo) {
    try {
      const [meta] = await bucket.getMetadata();
      bucketInfo = { bucket: meta.name, location: meta.location || "", storageClass: meta.storageClass || "" };
    } catch {
      bucketInfo = { bucket: bucket.name, location: "", storageClass: "" };
    }
  }
  return { provider: bucket.local ? "Own server (disk)" : config.useEmulators ? "Firebase Storage emulator (local)" : "Firebase Storage (Google Cloud Storage)", ...bucketInfo };
}

/** Refuse a material upload (video/audio – the rest goes to the database) that doesn't fit. */
export async function assertMaterialSpace(bytes, fileName) {
  if (fileName && storesInDatabase(fileName)) return; // checked against the database limit when stored
  const u = await storageUsage({ fresh: true });
  if (u.materials.usedBytes + (bytes || 0) > u.materials.capBytes) {
    fail(400, `Learning-materials storage is full (${fmtGb(u.materials.usedBytes)} of ${fmtGb(u.materials.capBytes)} used). Delete old materials or ask the admin for more space.`, "storage_full");
  }
}

/** Bytes used by recordings (bucket), for the recording limit. */
export async function recordingBytes() {
  return (await storageUsage({ fresh: true })).recordings.usedBytes;
}
