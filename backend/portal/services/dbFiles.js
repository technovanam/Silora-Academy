// ============================================================================
// ENCRYPTED FILES IN THE DATABASE
// Documents and images (PDF, Word, PowerPoint, Excel, text, images, ZIP) are kept in
// Firestore instead of Firebase Storage. Only videos and audio stay in Storage.
//
//   fileBlobs/{id}              – details: path, size, type, number of pieces
//   fileBlobs/{id}/chunks/{nnnnn} – the file in 900 KB pieces, each encrypted on its own
//                                 (AES-256-GCM, fresh random IV per piece, the piece's id
//                                 and number bound in, so pieces can't be swapped or edited)
//
// The key (FILE_ENCRYPTION_KEY, 32 random bytes in base64) lives only on the server.
// Losing it makes every stored document unreadable – keep a copy somewhere safe.
// Firestore keeps each record under 1 MiB, which is why files are split into pieces.
// ============================================================================
import crypto from "crypto";
import { AggregateField as FirestoreAggregateField } from "firebase-admin/firestore";
import { AggregateField as PgAggregateField } from "../pgstore.js";
import config from "../config.js";
import { db, C, usingPostgres } from "../firebase.js";
const AggregateField = usingPostgres ? PgAggregateField : FirestoreAggregateField;
import { fail } from "../util.js";

export const CHUNK_BYTES = 900 * 1024;
const KEY_ID = "k1";
const DEV_KEY_TEXT = "silora-dev-only-file-encryption-key";
const GB = 1024 ** 3;

let key = null;
function getKey() {
  if (key) return key;
  const v = (process.env.FILE_ENCRYPTION_KEY || "").trim();
  if (v) {
    const b = Buffer.from(v, "base64");
    if (b.length !== 32) throw new Error("FILE_ENCRYPTION_KEY must be 32 random bytes in base64. Make one with: node -e \"console.log(require('crypto').randomBytes(32).toString('base64'))\"");
    return (key = b);
  }
  // A real project must have its own key; the emulators may use a fixed development key
  if (!config.useEmulators) fail(500, "File encryption isn't set up on the server (FILE_ENCRYPTION_KEY is missing)", "no_file_key");
  return (key = crypto.createHash("sha256").update(DEV_KEY_TEXT).digest());
}

const idFor = (path) => crypto.createHash("sha256").update(String(path)).digest("hex");
const refFor = (path) => db.collection(C.fileBlobs).doc(idFor(path));
const pieceId = (i) => String(i).padStart(5, "0");

function seal(plain, aad) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", getKey(), iv);
  c.setAAD(Buffer.from(aad));
  const data = Buffer.concat([c.update(plain), c.final()]);
  return { iv, tag: c.getAuthTag(), data };
}
function open({ iv, tag, data }, aad) {
  const d = crypto.createDecipheriv("aes-256-gcm", getKey(), Buffer.from(iv));
  d.setAAD(Buffer.from(aad));
  d.setAuthTag(Buffer.from(tag));
  return Buffer.concat([d.update(Buffer.from(data)), d.final()]);
}

/** Space for files kept in the database (count + bytes). */
export async function dbFilesUsage() {
  const snap = await db.collection(C.fileBlobs).where("complete", "==", true).aggregate({ bytes: AggregateField.sum("size"), files: AggregateField.count() }).get();
  const { bytes, files } = snap.data();
  return { usedBytes: Number(bytes || 0), files: Number(files || 0), capBytes: config.dbFilesCapGb * GB };
}

const fmt = (b) => (b >= GB ? `${(b / GB).toFixed(2).replace(/\.?0+$/, "")} GB` : `${Math.round(b / 1048576)} MB`);
export async function assertDbSpace(bytes) {
  const u = await dbFilesUsage();
  if (u.usedBytes + (bytes || 0) > u.capBytes) fail(400, `File storage is full (${fmt(u.usedBytes)} of ${fmt(u.capBytes)} used). Delete old files or ask the admin for more space.`, "storage_full");
}

/** Encrypt and save a file under `path`. */
export async function putDbFile(path, buffer, { contentType, fileName }) {
  getKey(); // fail early, before writing anything, if there's no key
  const ref = refFor(path);
  const id = ref.id;
  const count = Math.max(1, Math.ceil(buffer.length / CHUNK_BYTES));
  // The details record is written last, so a half-written file is never served
  await ref.set({ path, complete: false, createdAt: new Date().toISOString() });
  try {
    const indexes = [...Array(count).keys()];
    for (let i = 0; i < indexes.length; i += 4) {
      await Promise.all(
        indexes.slice(i, i + 4).map((n) => {
          const part = buffer.subarray(n * CHUNK_BYTES, (n + 1) * CHUNK_BYTES);
          return ref.collection("chunks").doc(pieceId(n)).set({ n, ...seal(part, `${id}:${n}`) });
        })
      );
    }
    await ref.set({ path, fileName: fileName || "", contentType, size: buffer.length, chunkBytes: CHUNK_BYTES, chunks: count, cipher: "aes-256-gcm", keyId: KEY_ID, complete: true, createdAt: new Date().toISOString() });
  } catch (e) {
    await db.recursiveDelete(ref).catch(() => {});
    throw e;
  }
}

/** Details of a file kept in the database, or null if it lives elsewhere. */
export async function dbFileInfo(path) {
  const s = await refFor(path).get();
  return s.exists && s.data().complete ? s.data() : null;
}

/** Decrypted bytes [start, end] (inclusive), piece by piece. */
export async function* readDbFile(path, info, start = 0, end = info.size - 1) {
  const ref = refFor(path);
  const per = info.chunkBytes || CHUNK_BYTES;
  for (let n = Math.floor(start / per); n <= Math.floor(end / per); n++) {
    const s = await ref.collection("chunks").doc(pieceId(n)).get();
    if (!s.exists) throw new Error("Part of the file is missing");
    const plain = open(s.data(), `${ref.id}:${n}`);
    const from = n * per;
    yield plain.subarray(Math.max(0, start - from), Math.min(plain.length, end - from + 1));
  }
}

export async function deleteDbFiles(paths) {
  await Promise.all((paths || []).filter(Boolean).map((p) => db.recursiveDelete(refFor(p)).catch(() => {})));
}
