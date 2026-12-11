// ============================================================================
// DISKSTORE – files (recordings, videos, backups) on our own server's disk
// ============================================================================
// Offers the parts of the Google Cloud Storage "bucket" API the portal uses
// (file().save / createReadStream / createWriteStream / exists / getMetadata /
// setMetadata / delete / download / createResumableUpload, getFiles) so the
// rest of the code is unchanged.
//
//   <root>/obj/<path>          the file
//   <root>/meta/<path>.json    its details (type, size, download tokens …)
//   <root>/up/<id>.json        a resumable upload in progress (+ <id>.part)
//
// Resumable uploads use the same protocol as Google's (PUT with Content-Range,
// 308 = "carry on"), so the in-browser class recorder works as before.
import fs from "fs";
import fsp from "fs/promises";
import path from "path";
import crypto from "crypto";
import { Router } from "express";

const safe = (p) => {
  const clean = path.posix.normalize(String(p).replace(/\\/g, "/")).replace(/^\/+/, "");
  if (!clean || clean.startsWith("..") || clean.includes("/../") || clean.includes("\0")) throw new Error(`Bad file path: ${p}`);
  return clean;
};
const notFound = (p) => Object.assign(new Error(`No such object: ${p}`), { code: 404 });

export class DiskBucket {
  constructor(root, { publicUrl } = {}) {
    this.root = path.resolve(root);
    this.name = "server";
    this.local = true;
    this.publicUrl = (publicUrl || "").replace(/\/$/, "");
    for (const d of ["obj", "meta", "up"]) fs.mkdirSync(path.join(this.root, d), { recursive: true });
  }
  file(p) {
    return new DiskFile(this, safe(p));
  }
  async getMetadata() {
    return [{ name: this.name, location: "Own server", storageClass: "Disk" }];
  }
  // All files under a prefix, in one page
  async getFiles({ prefix = "" } = {}) {
    const base = path.join(this.root, "obj");
    const out = [];
    const walk = async (dir) => {
      let ents = [];
      try {
        ents = await fsp.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of ents) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) await walk(full);
        else {
          const name = path.relative(base, full).split(path.sep).join("/");
          if (!name.startsWith(prefix)) continue;
          const f = new DiskFile(this, name);
          f.metadata = await f._meta().catch(() => ({}));
          out.push(f);
        }
      }
    };
    // Only walk the folder the prefix points into
    const dirPart = prefix.includes("/") ? prefix.slice(0, prefix.lastIndexOf("/")) : "";
    await walk(dirPart ? path.join(base, safe(dirPart)) : base);
    return [out, null];
  }

  // ---- Resumable uploads (same protocol as Google Cloud Storage) -----------------------
  _upPaths(id) {
    if (!/^[a-f0-9]{48}$/.test(id)) throw notFound(id);
    return { info: path.join(this.root, "up", `${id}.json`), part: path.join(this.root, "up", `${id}.part`) };
  }
  async _newUpload(p, contentType) {
    const id = crypto.randomBytes(24).toString("hex");
    const { info, part } = this._upPaths(id);
    await fsp.writeFile(info, JSON.stringify({ path: p, contentType: contentType || "application/octet-stream", createdAt: new Date().toISOString() }));
    await fsp.writeFile(part, "");
    return `${this.publicUrl}/api/portal/storage/upload/${id}`;
  }
  _idOf(uri) {
    return String(uri || "").split("/upload/")[1]?.split(/[?#]/)[0] || "";
  }
  async _finish(id) {
    const { info, part } = this._upPaths(id);
    const up = JSON.parse(await fsp.readFile(info, "utf8"));
    const f = this.file(up.path);
    await fsp.mkdir(path.dirname(f._obj), { recursive: true });
    await fsp.rename(part, f._obj);
    const st = await fsp.stat(f._obj);
    await f._writeMeta({ contentType: up.contentType, size: String(st.size), timeCreated: new Date().toISOString(), updated: new Date().toISOString(), metadata: {} });
    await fsp.rm(info, { force: true });
    return st.size;
  }
  /** How far an upload has got: { done } | { done:false, bytes } | { gone } */
  async uploadStatus(uri) {
    const id = this._idOf(uri);
    try {
      const { part } = this._upPaths(id);
      const st = await fsp.stat(part);
      return { done: false, bytes: st.size };
    } catch {
      return { gone: true, status: 404 };
    }
  }
  /** Close an upload with what has arrived (the browser couldn't finish it) */
  /** Is a browser still sending pieces? (a piece arrived within the last `ms`) */
  async uploadActive(uri, ms = 60000) {
    try {
      const st = await fsp.stat(this._upPaths(this._idOf(uri)).part);
      return Date.now() - st.mtimeMs < ms;
    } catch {
      return false;
    }
  }
  async finishUpload(uri) {
    try {
      await this._finish(this._idOf(uri));
      return true;
    } catch {
      return false;
    }
  }
  /** Remove uploads nobody finished within two days */
  async cleanUploads(maxAgeMs = 2 * 86400000) {
    const dir = path.join(this.root, "up");
    for (const n of await fsp.readdir(dir).catch(() => [])) {
      const full = path.join(dir, n);
      const st = await fsp.stat(full).catch(() => null);
      if (st && Date.now() - st.mtimeMs > maxAgeMs) await fsp.rm(full, { force: true });
    }
  }

  /** Routes: the upload endpoint and token-checked downloads (mounted before sign-in) */
  router() {
    const r = Router();
    // PUT a piece: Content-Range "bytes a-b/total|*" with a body, or "bytes */total" to finish
    r.put("/storage/upload/:id", async (req, res) => {
      let paths;
      try {
        paths = this._upPaths(req.params.id);
        await fsp.access(paths.info);
      } catch {
        req.resume();
        return res.status(404).json({ error: "Upload not found or already finished" });
      }
      const m = /^bytes (?:(\d+)-(\d+)|\*)\/(\d+|\*)$/.exec(String(req.headers["content-range"] || "").trim());
      if (!m) {
        req.resume();
        return res.status(400).json({ error: "Content-Range required" });
      }
      const total = m[3] === "*" ? null : Number(m[3]);
      const gone = () => res.status(404).json({ error: "Upload not found or already finished" });
      let size;
      try {
        size = (await fsp.stat(paths.part)).size;
      } catch {
        req.resume();
        return gone(); // closed in the meantime (the class ended and the recording was saved)
      }
      const reply = async () => {
        if (total != null && size === total) {
          await this._finish(req.params.id);
          return res.status(200).json({ ok: true, size });
        }
        if (size) res.set("Range", `bytes=0-${size - 1}`);
        return res.status(308).end();
      };
      if (m[1] == null) {
        req.resume();
        return reply();
      }
      const start = Number(m[1]);
      const end = Number(m[2]);
      if (start > size) {
        req.resume();
        return res.status(416).json({ error: `Missing data: have ${size} bytes, piece starts at ${start}` });
      }
      // A piece sent again (retry): write it over what came before
      if (start < size) {
        await fsp.truncate(paths.part, start);
        size = start;
      }
      const ws = fs.createWriteStream(paths.part, { flags: "a" });
      try {
        await new Promise((resolve, reject) => {
          req.on("error", reject);
          ws.on("error", reject);
          ws.on("finish", resolve);
          req.pipe(ws);
        });
      } catch {
        ws.destroy();
        return res.status(500).json({ error: "Upload interrupted" });
      }
      try {
        size = (await fsp.stat(paths.part)).size;
      } catch {
        return gone();
      }
      if (size !== end + 1) {
        await fsp.truncate(paths.part, start);
        return res.status(400).json({ error: "Piece size does not match Content-Range" });
      }
      return reply();
    });
    // Download with a token kept in the file's details (like Firebase download links)
    r.get("/storage/o/:path(*)", async (req, res) => {
      try {
        const f = this.file(req.params.path);
        const meta = await f._meta();
        const tokens = String(meta.metadata?.firebaseStorageDownloadTokens || "").split(",").filter(Boolean);
        if (!req.query.token || !tokens.includes(String(req.query.token))) return res.status(403).json({ error: "Not allowed" });
        res.sendFile(f._obj, { headers: { "Content-Type": meta.contentType || "application/octet-stream", "Cache-Control": "private, max-age=3600" }, acceptRanges: true });
      } catch {
        res.status(404).json({ error: "File not found" });
      }
    });
    return r;
  }
}

class DiskFile {
  constructor(bucket, name) {
    this.bucket = bucket;
    this.name = name;
    this._obj = path.join(bucket.root, "obj", ...name.split("/"));
    this._metaPath = path.join(bucket.root, "meta", ...name.split("/")) + ".json";
  }
  async _meta() {
    const st = await fsp.stat(this._obj).catch(() => null);
    if (!st) throw notFound(this.name);
    let m = {};
    try {
      m = JSON.parse(await fsp.readFile(this._metaPath, "utf8"));
    } catch {}
    return { name: this.name, bucket: this.bucket.name, contentType: "application/octet-stream", timeCreated: st.birthtime.toISOString(), ...m, size: String(st.size), updated: st.mtime.toISOString() };
  }
  async _writeMeta(m) {
    await fsp.mkdir(path.dirname(this._metaPath), { recursive: true });
    await fsp.writeFile(this._metaPath, JSON.stringify(m));
  }
  async exists() {
    return [!!(await fsp.stat(this._obj).catch(() => null))];
  }
  async getMetadata() {
    return [await this._meta()];
  }
  async setMetadata({ contentType, metadata } = {}) {
    const cur = await this._meta();
    await this._writeMeta({ ...cur, ...(contentType ? { contentType } : {}), metadata: { ...(cur.metadata || {}), ...(metadata || {}) } });
    return [await this._meta()];
  }
  async save(data, opts = {}) {
    await fsp.mkdir(path.dirname(this._obj), { recursive: true });
    const tmp = `${this._obj}.tmp-${process.pid}-${Date.now()}`;
    await fsp.writeFile(tmp, data);
    await fsp.rename(tmp, this._obj);
    const now = new Date().toISOString();
    await this._writeMeta({ contentType: opts.contentType || opts.metadata?.contentType || "application/octet-stream", timeCreated: now, metadata: opts.metadata?.metadata || {} });
  }
  async download() {
    try {
      return [await fsp.readFile(this._obj)];
    } catch {
      throw notFound(this.name);
    }
  }
  createReadStream({ start, end } = {}) {
    return fs.createReadStream(this._obj, { start, end });
  }
  // Written to a temporary file and moved into place when complete
  createWriteStream(opts = {}) {
    fs.mkdirSync(path.dirname(this._obj), { recursive: true });
    const tmp = `${this._obj}.tmp-${process.pid}-${Date.now()}`;
    const ws = fs.createWriteStream(tmp);
    let moved = false;
    const origEnd = ws.end.bind(ws);
    ws.end = (...args) => {
      const cb = typeof args[args.length - 1] === "function" ? args.pop() : null;
      origEnd(...args, async () => {
        moved = true; // finished writing: from here the file is moved, not thrown away
        try {
          await fsp.rename(tmp, this._obj);
          await this._writeMeta({ contentType: opts.contentType || opts.metadata?.contentType || "application/octet-stream", timeCreated: new Date().toISOString(), metadata: opts.metadata?.metadata || {} });
          cb?.();
        } catch (e) {
          ws.emit("error", e);
        }
      });
      return ws;
    };
    // Given up half-way (destroy / error): throw the partial file away once it is closed
    ws.on("close", () => {
      if (!moved) fs.rm(tmp, { force: true }, () => {});
    });
    return ws;
  }
  async delete({ ignoreNotFound } = {}) {
    const had = await fsp.stat(this._obj).catch(() => null);
    if (!had && !ignoreNotFound) throw notFound(this.name);
    await fsp.rm(this._obj, { force: true });
    await fsp.rm(this._metaPath, { force: true });
    return [{}];
  }
  async createResumableUpload({ metadata } = {}) {
    return [await this.bucket._newUpload(this.name, metadata?.contentType)];
  }
}
