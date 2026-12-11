// ============================================================================
// SECURE FILE STORAGE
// - Validates type by extension AND file signature ("magic bytes")
// - Optional malware scan through a ClamAV daemon (open source)
// - Files live in Firebase Storage and are only served through the API,
//   using short-lived signed links (no public URLs)
// - Where a file is kept:
//     video and audio            → Firebase Storage
//     everything else (PDF, Office, images, text, ZIP) → the database, encrypted
//     (services/dbFiles.js)
// ============================================================================
import net from "net";
import path from "path";
import os from "os";
import fsp from "fs/promises";
import { execFile } from "child_process";
import config from "../config.js";
import { bucket } from "../firebase.js";
import { fail, signToken } from "../util.js";
import { putDbFile, dbFileInfo, readDbFile, deleteDbFiles, assertDbSpace } from "./dbFiles.js";

// iPhone / Samsung photos (HEIC/HEIF): an "ftyp" box with an image brand
const isHeic = (b) => b.slice(4, 8).toString() === "ftyp" && /^(heic|heix|hevc|hevx|heim|heis|mif1|msf1|heif)$/.test(b.slice(8, 12).toString());
const SIGNATURES = {
  // The PDF standard allows the header anywhere in the first 1024 bytes (phone scanner apps
  // often put a few bytes before it)
  pdf: (b) => b.subarray(0, 1024).includes("%PDF-"),
  png: (b) => b.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
  jpg: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  gif: (b) => b.slice(0, 4).toString() === "GIF8",
  webp: (b) => b.slice(0, 4).toString() === "RIFF" && b.slice(8, 12).toString() === "WEBP",
  zip: (b) => b[0] === 0x50 && b[1] === 0x4b && (b[2] === 0x03 || b[2] === 0x05),
  ole: (b) => b.slice(0, 8).equals(Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])),
  mp4: (b) => b.slice(4, 8).toString() === "ftyp" && !isHeic(b),
  heic: (b) => isHeic(b),
  webm: (b) => b.slice(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3])),
  mp3: (b) => b.slice(0, 3).toString() === "ID3" || (b[0] === 0xff && (b[1] & 0xe0) === 0xe0),
  wav: (b) => b.slice(0, 4).toString() === "RIFF" && b.slice(8, 12).toString() === "WAVE",
  text: (b) => !b.slice(0, 8192).includes(0),
};

// extension → [signature check, content type, label]
export const MATERIAL_TYPES = {
  pdf: ["pdf", "application/pdf", "PDF"],
  doc: ["ole", "application/msword", "Word"],
  docx: ["zip", "application/vnd.openxmlformats-officedocument.wordprocessingml.document", "Word"],
  ppt: ["ole", "application/vnd.ms-powerpoint", "PowerPoint"],
  pptx: ["zip", "application/vnd.openxmlformats-officedocument.presentationml.presentation", "PowerPoint"],
  xls: ["ole", "application/vnd.ms-excel", "Excel"],
  xlsx: ["zip", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "Excel"],
  txt: ["text", "text/plain; charset=utf-8", "Text"],
  csv: ["text", "text/csv; charset=utf-8", "CSV"],
  png: ["png", "image/png", "Image"],
  jpg: ["jpg", "image/jpeg", "Image"],
  jpeg: ["jpg", "image/jpeg", "Image"],
  heic: ["heic", "image/heic", "Image"],
  heif: ["heic", "image/heif", "Image"],
  gif: ["gif", "image/gif", "Image"],
  webp: ["webp", "image/webp", "Image"],
  mp4: ["mp4", "video/mp4", "Video"],
  webm: ["webm", "video/webm", "Video"],
  mp3: ["mp3", "audio/mpeg", "Audio"],
  m4a: ["mp4", "audio/mp4", "Audio"],
  zip: ["zip", "application/zip", "ZIP"],
};

const BLOCKED_SIGNATURES = [
  (b) => b[0] === 0x4d && b[1] === 0x5a, // Windows executable (MZ)
  (b) => b.slice(0, 4).equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46])), // ELF
  (b) => b.slice(0, 2).toString() === "#!", // scripts
];

export function safeFileName(name) {
  const base = path.basename(String(name || "file")).normalize("NFKD");
  return base.replace(/[^\w.\- ()]+/g, "_").replace(/\s+/g, " ").trim().slice(0, 120) || "file";
}

/**
 * What a file really is, from its content (for files whose name has no or the wrong
 * extension – phones often hand over "Document" or "IMG_2045" without one).
 * Returns an extension, or "" when it can't be told safely.
 */
function sniffExt(buffer) {
  const head = buffer.subarray(0, 8192);
  if (SIGNATURES.pdf(head)) return "pdf";
  if (SIGNATURES.png(head)) return "png";
  if (SIGNATURES.jpg(head)) return "jpg";
  if (SIGNATURES.gif(head)) return "gif";
  if (SIGNATURES.webp(head)) return "webp";
  if (isHeic(head)) return "heic";
  if (SIGNATURES.webm(head)) return "webm";
  if (SIGNATURES.mp4(head)) return "mp4";
  if (SIGNATURES.zip(head)) {
    // Office files are ZIPs; the folder names inside tell which kind
    const all = buffer.toString("latin1");
    return all.includes("word/") ? "docx" : all.includes("xl/") ? "xlsx" : all.includes("ppt/") ? "pptx" : "zip";
  }
  if (SIGNATURES.ole(head)) {
    const all = buffer.toString("utf16le");
    return all.includes("WordDocument") ? "doc" : all.includes("Workbook") ? "xls" : all.includes("PowerPoint Document") ? "ppt" : "";
  }
  return "";
}

/** Validate an uploaded buffer. Returns { ext, contentType, label, fileName }. Throws 400 on failure.
 *  A file whose name has no or the wrong extension is accepted when its content is one of the
 *  allowed types; fileName then gets the right extension. */
export function validateFile(buffer, originalName, allowed = MATERIAL_TYPES, maxMb = config.maxMaterialMb) {
  if (!buffer?.length) fail(400, "The file is empty");
  if (buffer.length > maxMb * 1024 * 1024) fail(400, `File is too large (max ${maxMb} MB)`);
  const head = buffer.subarray(0, 8192);
  if (BLOCKED_SIGNATURES.some((f) => f(head))) fail(400, "Executable or script files aren't allowed");
  const fileName = safeFileName(originalName);
  const ext = path.extname(fileName).slice(1).toLowerCase();
  const rule = allowed[ext];
  if (rule && SIGNATURES[rule[0]](head)) return { ext, contentType: rule[1], label: rule[2], fileName };
  const real = sniffExt(buffer);
  const realRule = real && allowed[real];
  if (realRule && SIGNATURES[realRule[0]](head)) {
    const base = rule || !ext ? (ext ? fileName.slice(0, -(ext.length + 1)) : fileName) : fileName;
    return { ext: real, contentType: realRule[1], label: realRule[2], fileName: `${base || "file"}.${real}` };
  }
  if (!rule) fail(400, `This file type isn't allowed. Allowed: ${Object.keys(allowed).join(", ")}`);
  fail(400, `The file content doesn't match a .${ext} file`);
}

/** iPhone / Samsung HEIC photos → JPEG, so every browser can show them. null if no tool for it. */
let heicTool;
function run(cmd, args) {
  return new Promise((resolve, reject) => execFile(cmd, args, { timeout: 60000 }, (e) => (e ? reject(e) : resolve())));
}
async function heicToJpeg(buffer) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "heic-"));
  const src = path.join(dir, "in.heic");
  const out = path.join(dir, "out.jpg");
  try {
    await fsp.writeFile(src, buffer);
    for (const [cmd, args] of heicTool ? [heicTool] : [["heif-dec", ["-q", "88", src, out]], ["heif-convert", ["-q", "88", src, out]]]) {
      try {
        await run(cmd, args.map((a) => (a.endsWith("in.heic") ? src : a.endsWith("out.jpg") ? out : a)));
        heicTool = [cmd, args];
        return await fsp.readFile(out);
      } catch {
        /* try the next tool */
      }
    }
    return null;
  } finally {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Malware scan through a ClamAV daemon (clamd INSTREAM). Returns
 * { status: "clean" | "infected" | "skipped" | "error", detail }.
 */
function scanBuffer(buffer) {
  if (!config.clamdHost) return Promise.resolve({ status: "skipped", detail: "Malware scanner not configured" });
  return new Promise((resolve) => {
    const socket = net.createConnection({ host: config.clamdHost, port: config.clamdPort });
    let reply = "";
    socket.setTimeout(60000);
    socket.on("connect", () => {
      socket.write("zINSTREAM\0");
      for (let i = 0; i < buffer.length; i += 64 * 1024) {
        const part = buffer.subarray(i, i + 64 * 1024);
        const len = Buffer.alloc(4);
        len.writeUInt32BE(part.length);
        socket.write(len);
        socket.write(part);
      }
      socket.write(Buffer.alloc(4)); // zero-length chunk ends the stream
    });
    socket.on("data", (d) => (reply += d.toString()));
    socket.on("end", () => {
      const r = reply.replace(/\0/g, "").trim();
      if (/OK$/.test(r)) resolve({ status: "clean", detail: "ClamAV: OK" });
      else if (/FOUND$/.test(r)) resolve({ status: "infected", detail: r });
      else resolve({ status: "error", detail: r || "No reply from scanner" });
    });
    socket.on("timeout", () => {
      socket.destroy();
      resolve({ status: "error", detail: "Scanner timed out" });
    });
    socket.on("error", (e) => resolve({ status: "error", detail: e.message }));
  });
}

/** Video and audio stay in Firebase Storage; every other file goes to the database. */
const STORAGE_KINDS = new Set(["Video", "Audio"]);
export function storesInDatabase(originalName) {
  const rule = MATERIAL_TYPES[path.extname(originalName || "").slice(1).toLowerCase()];
  return !rule || !STORAGE_KINDS.has(rule[2]);
}

/** Validate + scan + store. Returns file metadata to save in Firestore. */
export async function storeUpload(storagePath, file, allowed = MATERIAL_TYPES, maxMb) {
  const info = validateFile(file.buffer, file.originalname, allowed, maxMb);
  if (info.ext === "heic") {
    const jpg = await heicToJpeg(file.buffer).catch(() => null);
    if (jpg?.length) {
      file = { ...file, buffer: jpg };
      Object.assign(info, { ext: "jpg", contentType: "image/jpeg", fileName: info.fileName.replace(/\.[^.]+$/, "") + ".jpg" });
    } else info.label = "Photo (HEIC)"; // kept as it is: downloadable, not shown inline
  }
  const scan = await scanBuffer(file.buffer);
  if (scan.status === "infected") fail(400, "This file was blocked by the malware scanner");
  const inDb = !STORAGE_KINDS.has(info.label);
  if (inDb) {
    await assertDbSpace(file.buffer.length);
    await putDbFile(storagePath, file.buffer, { contentType: info.contentType, fileName: info.fileName });
  } else {
    await bucket.file(storagePath).save(file.buffer, {
      contentType: info.contentType,
      resumable: false,
      metadata: { metadata: { originalName: info.fileName, scan: scan.status } },
    });
  }
  return {
    store: inDb ? "database" : "storage",
    path: storagePath,
    fileName: info.fileName,
    contentType: info.contentType,
    kind: info.label,
    size: file.buffer.length,
    scan: scan.status,
  };
}

export async function deleteStored(paths) {
  const list = (paths || []).filter(Boolean);
  await Promise.all([deleteDbFiles(list), ...list.map((p) => bucket.file(p).delete({ ignoreNotFound: true }).catch(() => {}))]);
}

/** A link the browser can open directly (valid for a few minutes). */
export function fileLink({ path: p, fileName, contentType, download }) {
  const token = signToken({ p, n: fileName, t: contentType, d: download ? 1 : 0 });
  return `${config.apiPublicUrl}/api/portal/files/${token}`;
}

/** Stream a stored file, supporting HTTP Range (needed for video seeking). */
export async function streamFile(req, res, { p, n, t, d }) {
  // Files in the database are decrypted on the way out; older files may still be in Storage
  const dbInfo = await dbFileInfo(p);
  const file = dbInfo ? null : bucket.file(p);
  let size, storedType;
  if (dbInfo) {
    size = dbInfo.size;
    storedType = dbInfo.contentType;
  } else {
    const [exists] = await file.exists();
    if (!exists) fail(404, "File not found");
    const [meta] = await file.getMetadata();
    size = Number(meta.size);
    storedType = meta.contentType;
  }
  const type = t || storedType || "application/octet-stream";
  const send = async (start, end) => {
    if (!dbInfo) return file.createReadStream({ start, end }).on("error", () => res.destroy()).pipe(res);
    try {
      for await (const part of readDbFile(p, dbInfo, start, end)) if (!res.write(part)) await new Promise((r) => res.once("drain", r));
      res.end();
    } catch {
      res.destroy();
    }
  };
  res.setHeader("Content-Type", type);
  res.setHeader("Accept-Ranges", "bytes");
  res.setHeader("Cache-Control", "private, no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Content-Disposition", `${d ? "attachment" : "inline"}; filename*=UTF-8''${encodeURIComponent(n || "file")}`);

  const range = req.headers.range && /bytes=(\d*)-(\d*)/.exec(req.headers.range);
  if (range) {
    const start = range[1] ? Number(range[1]) : 0;
    const end = range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
    if (start >= size || start > end) {
      res.status(416).setHeader("Content-Range", `bytes */${size}`);
      return res.end();
    }
    res.status(206);
    res.setHeader("Content-Range", `bytes ${start}-${end}/${size}`);
    res.setHeader("Content-Length", end - start + 1);
    await send(start, end);
  } else {
    res.setHeader("Content-Length", size);
    if (!size) return res.end();
    await send(0, size - 1);
  }
}
