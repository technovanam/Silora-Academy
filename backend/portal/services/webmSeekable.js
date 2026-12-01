// ============================================================================
// MAKE BROWSER RECORDINGS SEEKABLE
// The browser's MediaRecorder writes WebM "live": no total duration and no index
// of where each part of the video is (Cues). Players then count up from 0, show
// no length and can't jump ahead. This rewrites a finished recording into a
// normal WebM file with the duration, an index (Cues) and a SeekHead:
//   pass 1 – read the file once and note every Cluster (position, time, keyframe)
//   pass 2 – write the new header, then copy every Cluster unchanged
// The video and sound data are copied byte for byte (no re-encoding), and both
// passes stream, so memory use stays small whatever the size of the recording.
// ============================================================================
const ID = {
  EBML: 0x1a45dfa3,
  Segment: 0x18538067,
  SeekHead: 0x114d9b74,
  Info: 0x1549a966,
  Tracks: 0x1654ae6b,
  Cues: 0x1c53bb6b,
  Cluster: 0x1f43b675,
  Void: 0xec,
  Timecode: 0xe7,
  SimpleBlock: 0xa3,
  BlockGroup: 0xa0,
  Block: 0xa1,
  TimecodeScale: 0x2ad7b1,
  Duration: 0x4489,
  TrackEntry: 0xae,
  TrackNumber: 0xd7,
  TrackType: 0x83,
};
// Elements that can follow a Cluster at the top level (ends a Cluster of unknown size)
const LEVEL1 = new Set([ID.Cluster, ID.Cues, ID.SeekHead, ID.Info, ID.Tracks, 0x1254c367, 0x1043a770, 0x1941a469]);

// ---- streaming reader -----------------------------------------------------------
class Reader {
  constructor(stream) {
    this.it = stream[Symbol.asyncIterator]();
    this.buf = Buffer.alloc(0);
    this.pos = 0;
  }
  async more() {
    const r = await this.it.next();
    if (r.done) return false;
    this.buf = this.buf.length ? Buffer.concat([this.buf, r.value]) : r.value;
    return true;
  }
  async ensure(n) {
    while (this.buf.length < n) if (!(await this.more())) return false;
    return true;
  }
  async atEnd() {
    return !(await this.ensure(1));
  }
  async read(n) {
    if (!(await this.ensure(n))) throw new Error("Unexpected end of the recording file");
    const b = Buffer.from(this.buf.subarray(0, n));
    this.buf = this.buf.subarray(n);
    this.pos += n;
    return b;
  }
  // Consume n bytes, handing each piece to `sink` (or dropping it)
  async pass(n, sink) {
    while (n > 0) {
      if (!this.buf.length && !(await this.more())) throw new Error("Unexpected end of the recording file");
      const k = Math.min(n, this.buf.length);
      const piece = this.buf.subarray(0, k);
      this.buf = this.buf.subarray(k);
      this.pos += k;
      n -= k;
      if (sink) await sink(piece);
    }
  }
  async peekId() {
    if (!(await this.ensure(1))) return null;
    const len = vintLength(this.buf[0]);
    if (len > 4 || !(await this.ensure(len))) return null;
    return this.buf.readUIntBE(0, len);
  }
  async readId() {
    await this.ensure(1);
    const len = vintLength(this.buf[0]);
    if (len > 4) throw new Error("Not a WebM file");
    return (await this.read(len)).readUIntBE(0, len);
  }
  async readSize() {
    await this.ensure(1);
    const len = vintLength(this.buf[0]);
    const b = await this.read(len);
    let v = b[0] & (0xff >> len);
    let allOnes = v === 0xff >> len;
    for (let i = 1; i < len; i++) {
      v = v * 256 + b[i];
      if (b[i] !== 0xff) allOnes = false;
    }
    return allOnes ? -1 : v; // -1 = unknown size (live recording)
  }
}
const vintLength = (b0) => {
  for (let i = 0; i < 8; i++) if (b0 & (0x80 >> i)) return i + 1;
  throw new Error("Not a WebM file");
};

// ---- parsing helpers on an in-memory buffer -------------------------------------------
function* children(buf) {
  let p = 0;
  while (p < buf.length) {
    const il = vintLength(buf[p]);
    const id = buf.readUIntBE(p, il);
    p += il;
    const sl = vintLength(buf[p]);
    let size = buf[p] & (0xff >> sl);
    for (let i = 1; i < sl; i++) size = size * 256 + buf[p + i];
    p += sl;
    yield { id, data: buf.subarray(p, p + size), start: p - il - sl, end: p + size };
    p += size;
  }
}
const uint = (b) => (b.length ? b.readUIntBE(0, Math.min(b.length, 6)) : 0);

// ---- writing helpers ------------------------------------------------------------------
const idBytes = (id) => {
  const len = id > 0xffffff ? 4 : id > 0xffff ? 3 : id > 0xff ? 2 : 1;
  const b = Buffer.alloc(len);
  b.writeUIntBE(id, 0, len);
  return b;
};
// Sizes are always written as 8-byte numbers so header sizes are known in advance
const size8 = (n) => {
  const b = Buffer.alloc(8);
  b[0] = 0x01;
  b.writeUIntBE(Math.floor(n / 2 ** 32), 1, 3);
  b.writeUInt32BE(n % 2 ** 32, 4);
  return b;
};
const el = (id, payload) => Buffer.concat([idBytes(id), size8(payload.length), payload]);
const u64 = (n) => {
  const b = Buffer.alloc(8);
  b.writeUInt32BE(Math.floor(n / 2 ** 32), 0);
  b.writeUInt32BE(n % 2 ** 32, 4);
  return b;
};
const f64 = (n) => {
  const b = Buffer.alloc(8);
  b.writeDoubleBE(n);
  return b;
};

/** Pass 1: where everything is. */
async function scan(stream) {
  const r = new Reader(stream);
  if ((await r.readId()) !== ID.EBML) throw new Error("Not a WebM file");
  const ebmlSize = await r.readSize();
  const ebmlBody = await r.read(ebmlSize);
  if ((await r.readId()) !== ID.Segment) throw new Error("WebM file without a Segment");
  await r.readSize();
  const out = { ebml: el(ID.EBML, ebmlBody), info: null, tracks: null, extras: [], clusters: [], scale: 1000000, videoTrack: null, hadDuration: false, lastTime: 0 };
  while (!(await r.atEnd())) {
    const id = await r.readId();
    const size = await r.readSize();
    if (id === ID.Cluster) {
      const c = { payloadStart: r.pos, time: 0, keyTime: null };
      const stop = size >= 0 ? r.pos + size : Infinity;
      while (r.pos < stop && !(await r.atEnd())) {
        const next = await r.peekId();
        if (size < 0 && LEVEL1.has(next)) break; // the next top-level element: this cluster is over
        const cid = await r.readId();
        const csize = await r.readSize();
        if (csize < 0) throw new Error("Unexpected unknown-size element inside a cluster");
        if (cid === ID.Timecode) c.time = uint(await r.read(csize));
        else if (cid === ID.SimpleBlock || cid === ID.BlockGroup) {
          let head;
          let rest = csize;
          let groupKey = false;
          if (cid === ID.SimpleBlock) {
            head = await r.read(Math.min(csize, 12));
            rest -= head.length;
          } else {
            // Chrome writes video frames as BlockGroups: a keyframe has no ReferenceBlock (0xFB)
            const body = await r.read(csize);
            rest = 0;
            groupKey = true;
            for (const ch of children(body)) {
              if (ch.id === ID.Block) head = ch.data.subarray(0, 12);
              if (ch.id === 0xfb) groupKey = false;
            }
          }
          if (head) {
            const tl = vintLength(head[0]);
            const track = head[0] & (0xff >> tl);
            const rel = head.readInt16BE(tl);
            const key = cid === ID.SimpleBlock ? !!(head[tl + 2] & 0x80) : groupKey;
            const t = c.time + rel;
            if (t > out.lastTime) out.lastTime = t;
            if (key && c.keyTime === null && (out.videoTrack === null || track === out.videoTrack)) c.keyTime = t;
          }
          await r.pass(rest);
        } else await r.pass(csize);
      }
      c.payloadEnd = r.pos;
      out.clusters.push(c);
    } else {
      if (size < 0) throw new Error("Unexpected unknown-size element");
      const body = await r.read(size);
      if (id === ID.Info) {
        out.info = body;
        for (const ch of children(body)) {
          if (ch.id === ID.TimecodeScale) out.scale = uint(ch.data);
          if (ch.id === ID.Duration) out.hadDuration = true;
        }
      } else if (id === ID.Tracks) {
        out.tracks = body;
        for (const te of children(body)) {
          if (te.id !== ID.TrackEntry) continue;
          let num = null;
          let type = null;
          for (const ch of children(te.data)) {
            if (ch.id === ID.TrackNumber) num = uint(ch.data);
            if (ch.id === ID.TrackType) type = uint(ch.data);
          }
          if (type === 1 && out.videoTrack === null) out.videoTrack = num;
        }
      } else if (id !== ID.SeekHead && id !== ID.Cues && id !== ID.Void) out.extras.push(el(id, body));
    }
  }
  if (!out.info || !out.tracks || !out.clusters.length) throw new Error("The recording has no video data");
  return out;
}

/**
 * Rewrite a WebM recording so players know its length and can jump to any point.
 * open(start) must return a fresh readable stream of the source file from byte `start`.
 * write(buffer) appends to the new file. Returns { durationSec, bytes }.
 */
export async function makeSeekable(open, write) {
  const s = await scan(await open(0));

  // Info: the original fields (without any old Duration) + the real duration
  const infoParts = [];
  for (const ch of children(s.info)) if (ch.id !== ID.Duration) infoParts.push(s.info.subarray(ch.start, ch.end));
  const frame = Math.round(1e9 / 15 / s.scale); // one frame at 15 fps, in the file's time units
  const durationUnits = s.lastTime + frame;
  infoParts.push(el(ID.Duration, f64(durationUnits)));
  const info = el(ID.Info, Buffer.concat(infoParts));
  const tracks = el(ID.Tracks, s.tracks);
  const extras = Buffer.concat(s.extras);

  // Sizes that don't depend on positions (every number has a fixed width)
  const cued = s.clusters.filter((c) => c.keyTime !== null);
  const cuePoint = (c, pos) => el(0xbb, Buffer.concat([el(0xb3, u64(c.keyTime)), el(0xb7, Buffer.concat([el(0xf7, u64(s.videoTrack || 1)), el(0xf1, u64(pos))]))]));
  const cuesLen = cued.length ? el(ID.Cues, Buffer.concat(cued.map((c) => cuePoint(c, 0)))).length : 0;
  const seek = (id, pos) => el(0x4dbb, Buffer.concat([el(0x53ab, idBytes(id)), el(0x53ac, u64(pos))]));
  const seekHeadLen = el(ID.SeekHead, Buffer.concat([seek(ID.Info, 0), seek(ID.Tracks, 0), ...(cued.length ? [seek(ID.Cues, 0)] : [])])).length;

  // Positions inside the Segment
  const infoPos = seekHeadLen;
  const tracksPos = infoPos + info.length;
  const cuesPos = tracksPos + tracks.length + extras.length;
  let p = cuesPos + cuesLen;
  for (const c of s.clusters) {
    c.newPos = p;
    p += 4 + 8 + (c.payloadEnd - c.payloadStart);
  }
  const segmentLen = p;
  const seekHead = el(ID.SeekHead, Buffer.concat([seek(ID.Info, infoPos), seek(ID.Tracks, tracksPos), ...(cued.length ? [seek(ID.Cues, cuesPos)] : [])]));
  const cues = cued.length ? el(ID.Cues, Buffer.concat(cued.map((c) => cuePoint(c, c.newPos)))) : Buffer.alloc(0);

  // Pass 2: header, then every cluster copied as it is (now with its real size)
  await write(Buffer.concat([s.ebml, idBytes(ID.Segment), size8(segmentLen), seekHead, info, tracks, extras, cues]));
  const r = new Reader(await open(s.clusters[0].payloadStart));
  r.pos = s.clusters[0].payloadStart;
  for (const c of s.clusters) {
    await r.pass(c.payloadStart - r.pos); // anything between clusters (old cues, padding)
    await write(Buffer.concat([idBytes(ID.Cluster), size8(c.payloadEnd - c.payloadStart)]));
    await r.pass(c.payloadEnd - c.payloadStart, write);
  }
  return { durationSec: Math.round((durationUnits * s.scale) / 1e9), bytes: s.ebml.length + 12 + segmentLen, hadDuration: s.hadDuration, cues: cued.length };
}
