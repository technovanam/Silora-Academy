// ============================================================================
// One-time move: Firestore → PostgreSQL, Firebase Storage → this server's disk
// ============================================================================
// Reads with the Firebase settings in .env (FIREBASE_PROJECT_ID, FIRESTORE_DATABASE_ID,
// GOOGLE_APPLICATION_CREDENTIALS – or the emulators) and writes to DATABASE_URL and
// STORAGE_DIR. Firestore and Storage are only read, never changed.
//
//   node scripts/move-to-server.mjs            database + files
//   node scripts/move-to-server.mjs --db       database only
//   node scripts/move-to-server.mjs --files    files only
//   add --wipe to empty the target database first (a clean re-run)
import "dotenv/config";
import fs from "fs";
import fsp from "fs/promises";
import path from "path";
import { pipeline } from "stream/promises";
import { initializeApp, cert, applicationDefault } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";
import { getStorage } from "firebase-admin/storage";
import { Store } from "../portal/pgstore.js";
import { DiskBucket } from "../portal/diskstore.js";

const args = new Set(process.argv.slice(2));
const doDb = !args.has("--files");
const doFiles = !args.has("--db");
const emu = String(process.env.USE_FIREBASE_EMULATORS || "").toLowerCase() === "true";
if (emu) {
  process.env.FIRESTORE_EMULATOR_HOST ||= "127.0.0.1:8085";
  process.env.FIREBASE_STORAGE_EMULATOR_HOST ||= "127.0.0.1:9199";
}
const projectId = process.env.FIREBASE_PROJECT_ID || "demo-silora";
const opts = { projectId, storageBucket: process.env.FIREBASE_STORAGE_BUCKET || `${projectId}.appspot.com` };
if (!emu) {
  const p = process.env.GOOGLE_APPLICATION_CREDENTIALS;
  opts.credential = p && fs.existsSync(p) ? cert(JSON.parse(fs.readFileSync(p, "utf8"))) : applicationDefault();
}
const app = initializeApp(opts);
const fdb = process.env.FIRESTORE_DATABASE_ID && !emu ? getFirestore(app, process.env.FIRESTORE_DATABASE_ID) : getFirestore(app);
if (!process.env.DATABASE_URL || !process.env.STORAGE_DIR) {
  console.error("DATABASE_URL and STORAGE_DIR must be set");
  process.exit(1);
}
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

// Firestore-only value types → plain JSON (pgstore turns Timestamps into ISO text, Buffers into bytes)
function plain(v) {
  if (v === null || typeof v !== "object") return v;
  if (Buffer.isBuffer(v) || v instanceof Uint8Array) return Buffer.from(v);
  if (typeof v.toDate === "function" && typeof v.seconds === "number") return v.toDate().toISOString();
  if (typeof v.latitude === "number" && typeof v.longitude === "number" && Object.keys(v).length <= 2) return { latitude: v.latitude, longitude: v.longitude };
  if (v.constructor?.name === "DocumentReference") return v.path;
  if (Array.isArray(v)) return v.map(plain);
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, plain(x)]));
}

async function moveDb() {
  const pg = new Store(process.env.DATABASE_URL, { max: 4 });
  await pg.ready;
  if (args.has("--wipe")) {
    await pg.query("truncate docs");
    log("target database emptied");
  }
  const counts = {};
  let rows = [];
  let bytes = 0;
  const flush = async () => {
    if (!rows.length) return;
    await pg.importRows(rows);
    rows = [];
    bytes = 0;
  };
  const take = async (d) => {
    const data = plain(d.data());
    const coll = d.ref.parent.path.replace(/\/[^/]+\/([^/]+)$/, "/*/$1"); // conversations/*/messages
    counts[coll] = (counts[coll] || 0) + 1;
    rows.push({ path: d.ref.path, data });
    bytes += JSON.stringify(data).length;
    if (rows.length >= 300 || bytes > 6e6) await flush();
  };
  // Walk every collection and, below each document, its sub-collections. Asking Firestore
  // for sub-collections costs a round trip per document, so it is done for every document
  // only where the portal keeps them (and for a sample of 25 elsewhere, as a safety check);
  // --thorough asks for every document.
  const WITH_SUBS = new Set(["conversations", "fileBlobs", "liveRooms"]);
  const walk = async (collRef) => {
    const everyDoc = args.has("--thorough") || collRef.path.includes("/") || WITH_SUBS.has(collRef.id);
    let seen = 0;
    let last = null;
    for (;;) {
      let q = collRef.orderBy("__name__").limit(300);
      if (last) q = q.startAfter(last);
      const qs = await q.get();
      if (qs.empty) break;
      for (const d of qs.docs) {
        await take(d);
        if (everyDoc || seen++ < 25) {
          const subs = await d.ref.listCollections();
          if (subs.length && !everyDoc) console.log(`  NOTE: ${d.ref.path} has sub-collections – run again with --thorough`);
          for (const sub of subs) await walk(sub);
        }
      }
      last = qs.docs[qs.docs.length - 1];
      if (qs.size < 300) break;
    }
  };
  // Documents that only exist as parents of sub-collections (no fields of their own)
  const walkMissing = async (collRef) => {
    for (const ref of await collRef.listDocuments()) {
      const s = await ref.get();
      if (!s.exists) for (const sub of await ref.listCollections()) await walk(sub);
    }
  };
  for (const c of await fdb.listCollections()) {
    log("collection", c.id);
    await walk(c);
    await walkMissing(c);
  }
  await flush();
  // Check: the same number of documents on both sides
  const r = await pg.query("select regexp_replace(coll, '/[^/]+/([^/]+)$', '/*/\\1') as c, count(*)::int as n from docs group by 1");
  const have = Object.fromEntries(r.rows.map((x) => [x.c, x.n]));
  let ok = true;
  for (const [c, n] of Object.entries(counts).sort()) {
    const mark = have[c] === n || (args.has("--wipe") ? false : have[c] >= n) ? "ok" : "MISMATCH";
    if (mark !== "ok") ok = false;
    console.log(`  ${mark.padEnd(8)} ${c.padEnd(34)} firestore ${String(n).padStart(6)}   server ${String(have[c] || 0).padStart(6)}`);
  }
  log(ok ? "database moved, all counts match" : "database moved WITH MISMATCHES");
  await pg.close();
  return ok;
}

async function moveFiles() {
  const src = getStorage(app).bucket();
  const dst = new DiskBucket(process.env.STORAGE_DIR, { publicUrl: process.env.API_PUBLIC_URL });
  const [files] = await src.getFiles();
  let n = 0;
  let total = 0;
  let skipped = 0;
  for (const f of files) {
    if (f.name.endsWith("/")) continue;
    const meta = f.metadata || {};
    const out = dst.file(f.name);
    const [exists] = await out.exists();
    if (exists && Number((await out.getMetadata())[0].size) === Number(meta.size)) {
      skipped++;
      continue;
    }
    await fsp.mkdir(path.dirname(out._obj), { recursive: true });
    const tmp = `${out._obj}.part-move`;
    await pipeline(f.createReadStream(), fs.createWriteStream(tmp));
    await fsp.rename(tmp, out._obj);
    await out._writeMeta({ contentType: meta.contentType || "application/octet-stream", timeCreated: meta.timeCreated, metadata: meta.metadata || {} });
    const size = (await fsp.stat(out._obj)).size;
    if (size !== Number(meta.size)) throw new Error(`size check failed for ${f.name}: ${size} ≠ ${meta.size}`);
    n++;
    total += size;
    if (n % 20 === 0) log(`  ${n} files, ${(total / 1048576).toFixed(0)} MB`);
  }
  log(`files moved: ${n} new (${(total / 1048576).toFixed(1)} MB), ${skipped} already there, ${files.length} in the bucket`);
  return true;
}

let ok = true;
if (doDb) ok = (await moveDb()) && ok;
if (doFiles) ok = (await moveFiles()) && ok;
process.exit(ok ? 0 : 1);
