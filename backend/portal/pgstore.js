// ============================================================================
// PGSTORE – the portal's database on PostgreSQL (our own server)
// ============================================================================
// The portal was written against Firestore. This module offers the same calls
// (collection / doc / where / orderBy / limit / get / set / update / delete /
// batch / getAll / count / aggregate / recursiveDelete and FieldValue) so the
// routes keep working unchanged, but every document lives in one PostgreSQL
// table:
//
//   docs(path, coll, id, data jsonb, created_at, updated_at)
//     path = "users/abc" or "conversations/c1/messages/m1"
//     coll = the collection the document is in ("conversations/c1/messages")
//
// Writes take a per-document lock inside a transaction, so increments and
// array changes made at the same time never overwrite each other.
// Binary values (Buffers) are stored as {"__b64": "..."} and come back as Buffers.
import pg from "pg";
import crypto from "crypto";

// ---- FieldValue / AggregateField (same names as firebase-admin) ------------------------
class Sentinel {
  constructor(kind, value) {
    this.kind = kind;
    this.value = value;
  }
}
export const FieldValue = {
  delete: () => new Sentinel("delete"),
  increment: (n) => new Sentinel("increment", Number(n) || 0),
  arrayUnion: (...v) => new Sentinel("arrayUnion", v),
  arrayRemove: (...v) => new Sentinel("arrayRemove", v),
  serverTimestamp: () => new Sentinel("serverTimestamp"),
};
export const AggregateField = {
  count: () => ({ op: "count" }),
  sum: (field) => ({ op: "sum", field }),
  average: (field) => ({ op: "avg", field }),
};

// ---- Values ---------------------------------------------------------------------------
const isPlain = (v) => v !== null && typeof v === "object" && !Array.isArray(v) && !(v instanceof Sentinel) && !Buffer.isBuffer(v) && !(v instanceof Uint8Array) && !(v instanceof Date);

// To JSON for the database: drop undefined, Buffers → {__b64}, Dates → ISO text
function encode(v) {
  if (v === undefined) return undefined;
  if (v === null) return null;
  if (Buffer.isBuffer(v) || v instanceof Uint8Array) return { __b64: Buffer.from(v).toString("base64") };
  if (v instanceof Date) return v.toISOString();
  if (typeof v?.toDate === "function" && typeof v?.seconds === "number") return v.toDate().toISOString(); // a Firestore Timestamp
  if (typeof v === "string") return v.includes("\u0000") ? v.replace(/\u0000/g, "") : v;
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (Array.isArray(v)) return v.map((x) => (x === undefined ? null : encode(x)));
  if (typeof v === "object") {
    const out = {};
    for (const [k, x] of Object.entries(v)) {
      const e = encode(x);
      if (e !== undefined) out[k] = e;
    }
    return out;
  }
  return v;
}
// From the database: {__b64} → Buffer
function decode(v) {
  if (v === null || typeof v !== "object") return v;
  if (Array.isArray(v)) return v.map(decode);
  if (typeof v.__b64 === "string" && Object.keys(v).length === 1) return Buffer.from(v.__b64, "base64");
  const out = {};
  for (const [k, x] of Object.entries(v)) out[k] = decode(x);
  return out;
}
const same = (a, b) => JSON.stringify(encode(a)) === JSON.stringify(encode(b));
const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

// Apply a value (or a FieldValue) on top of what is there
function resolve(cur, v) {
  if (!(v instanceof Sentinel)) return encode(v);
  switch (v.kind) {
    case "increment":
      return (typeof cur === "number" ? cur : 0) + v.value;
    case "arrayUnion": {
      const arr = Array.isArray(cur) ? [...cur] : [];
      for (const x of v.value) if (!arr.some((y) => same(y, x))) arr.push(encode(x));
      return arr;
    }
    case "arrayRemove":
      return (Array.isArray(cur) ? cur : []).filter((y) => !v.value.some((x) => same(y, x)));
    case "serverTimestamp":
      return new Date().toISOString();
    default:
      return undefined;
  }
}
const isDelete = (v) => v instanceof Sentinel && v.kind === "delete";

// set(): whole document; set(merge): maps merged deeply
function applySet(cur, data, merge) {
  const base = merge && isPlain(cur) ? cur : {};
  const walk = (target, src) => {
    for (const [k, v] of Object.entries(src)) {
      if (v === undefined) continue;
      if (isDelete(v)) delete target[k];
      else if (isPlain(v) && merge) {
        if (!isPlain(target[k])) target[k] = {};
        walk(target[k], v);
      } else if (isPlain(v)) target[k] = walkFresh(v);
      else target[k] = resolve(target[k], v);
    }
    return target;
  };
  const walkFresh = (obj) => walk({}, obj);
  return walk(base, data);
}
// update(): keys are field paths ("a.b"), each value replaces that field
function applyUpdate(cur, data) {
  const doc = isPlain(cur) ? cur : {};
  for (const [key, v] of Object.entries(data)) {
    if (v === undefined) continue;
    const parts = key.split(".");
    let t = doc;
    for (const p of parts.slice(0, -1)) {
      if (!isPlain(t[p])) {
        if (isDelete(v)) {
          t = null;
          break;
        }
        t[p] = {};
      }
      t = t[p];
    }
    if (!t) continue;
    const last = parts[parts.length - 1];
    if (isDelete(v)) delete t[last];
    else t[last] = isPlain(v) ? applySet({}, v, false) : resolve(t[last], v);
  }
  return doc;
}

function storeError(code, message) {
  const e = new Error(message);
  e.code = code; // same numbers as Firestore (5 = not found, 6 = already exists)
  return e;
}

// ---- Snapshots ------------------------------------------------------------------------
class DocumentSnapshot {
  constructor(ref, data, row) {
    this.ref = ref;
    this.id = ref.id;
    this.exists = data !== undefined;
    this._data = data;
    if (row) {
      this.createTime = row.created_at;
      this.updateTime = row.updated_at;
    }
  }
  data() {
    return this._data === undefined ? undefined : decode(clone(this._data));
  }
  get(field) {
    let v = this._data;
    for (const p of String(field).split(".")) v = v == null ? undefined : v[p];
    return decode(clone(v));
  }
}
class QuerySnapshot {
  constructor(docs) {
    this.docs = docs;
    this.size = docs.length;
    this.empty = docs.length === 0;
  }
  forEach(fn) {
    this.docs.forEach(fn);
  }
}

// ---- Paths ----------------------------------------------------------------------------
const AUTO = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
const autoId = () => Array.from(crypto.randomBytes(20), (b) => AUTO[b % 62]).join("");
const cleanPath = (p) => String(p).split("/").filter(Boolean).join("/");
const fieldPath = (f) => `{${String(f).split(".").map((s) => `"${s.replace(/"/g, '\\"')}"`).join(",")}}`;
// {a:{b: value}} for a containment test on "a.b"
const nest = (f, value) => String(f).split(".").reduceRight((acc, k) => ({ [k]: acc }), value);

// ---- References -----------------------------------------------------------------------
class DocumentReference {
  constructor(store, path) {
    this._s = store;
    this.path = path;
    const i = path.lastIndexOf("/");
    this.id = path.slice(i + 1);
    this._coll = path.slice(0, i);
  }
  get parent() {
    return new CollectionReference(this._s, this._coll);
  }
  collection(name) {
    return new CollectionReference(this._s, `${this.path}/${cleanPath(name)}`);
  }
  async get() {
    const r = await this._s.query("select data, created_at, updated_at from docs where path = $1", [this.path]);
    return new DocumentSnapshot(this, r.rows[0]?.data, r.rows[0]);
  }
  set(data, opts = {}) {
    return this._s._write([{ ref: this, op: "set", data, merge: !!opts.merge }]);
  }
  update(data) {
    return this._s._write([{ ref: this, op: "update", data }]);
  }
  create(data) {
    return this._s._write([{ ref: this, op: "create", data }]);
  }
  delete() {
    return this._s._write([{ ref: this, op: "delete" }]);
  }
  isEqual(other) {
    return other?.path === this.path;
  }
}

class Query {
  constructor(store, coll, filters = [], orders = [], lim = null) {
    this._s = store;
    this._coll = coll;
    this._f = filters;
    this._o = orders;
    this._l = lim;
  }
  where(field, op, value) {
    return new Query(this._s, this._coll, [...this._f, { field, op, value }], this._o, this._l);
  }
  orderBy(field, dir = "asc") {
    return new Query(this._s, this._coll, this._f, [...this._o, { field, dir: String(dir).toLowerCase() === "desc" ? "desc" : "asc" }], this._l);
  }
  limit(n) {
    return new Query(this._s, this._coll, this._f, this._o, Math.max(0, Number(n) || 0));
  }
  // WHERE … for this query; returns null when nothing can match (e.g. "in" with an empty list)
  _sql(params) {
    const add = (v) => {
      params.push(v);
      return `$${params.length}`;
    };
    const where = [`coll = ${add(this._coll)}`];
    for (const { field, op, value } of this._f) {
      // the field path is only sent when the condition uses it (an unused parameter has no type)
      let fpp;
      const fpRef = () => (fpp ||= add(fieldPath(field)));
      const v = encode(value);
      const contains = (x) => `data @> ${add(JSON.stringify(nest(field, x)))}::jsonb`;
      if (op === "==") where.push(contains(v));
      else if (op === "array-contains") where.push(contains([v]));
      else if (op === "in" || op === "array-contains-any") {
        if (!Array.isArray(v) || !v.length) return null;
        where.push(`(${v.map((x) => contains(op === "in" ? x : [x])).join(" or ")})`);
      } else if (op === "not-in") {
        if (!Array.isArray(v) || !v.length) where.push(`data #> ${fpRef()}::text[] is not null`);
        else where.push(`data #> ${fpRef()}::text[] is not null and not (${v.map((x) => contains(x)).join(" or ")})`);
      } else if (op === "!=") where.push(`data #> ${fpRef()}::text[] is not null and not ${contains(v)}`);
      else if (["<", "<=", ">", ">="].includes(op)) {
        if (typeof v === "number") where.push(`jsonb_typeof(data #> ${fpRef()}::text[]) = 'number' and (data #>> ${fpRef()}::text[])::numeric ${op} ${add(v)}::numeric`);
        else if (typeof v === "string") where.push(`jsonb_typeof(data #> ${fpRef()}::text[]) = 'string' and (data #>> ${fpRef()}::text[]) collate "C" ${op} ${add(v)}::text collate "C"`);
        else if (typeof v === "boolean") where.push(`jsonb_typeof(data #> ${fpRef()}::text[]) = 'boolean' and (data #>> ${fpRef()}::text[])::boolean ${op} ${add(v)}::boolean`);
        else return null;
      } else throw new Error(`Unsupported query operator: ${op}`);
    }
    for (const { field } of this._o) where.push(`data #> ${add(fieldPath(field))}::text[] is not null`);
    return where.join(" and ");
  }
  _orderSql(params) {
    const add = (v) => {
      params.push(v);
      return `$${params.length}`;
    };
    const parts = [];
    // Like Firestore: fields with a range filter are ordered by too (after any orderBy)
    const ranged = [...new Set(this._f.filter((f) => ["<", "<=", ">", ">=", "!=", "not-in"].includes(f.op)).map((f) => f.field))].filter((f) => !this._o.some((o) => o.field === f)).sort();
    const orders = [...this._o, ...ranged.map((field) => ({ field, dir: this._o.length ? this._o[this._o.length - 1].dir : "asc" }))];
    for (const { field, dir } of orders) {
      const fp = add(fieldPath(field));
      const x = `data #> ${fp}::text[]`;
      // Firestore order: null < booleans < numbers < strings < arrays < maps
      parts.push(
        `case jsonb_typeof(${x}) when 'null' then 0 when 'boolean' then 1 when 'number' then 2 when 'string' then 3 when 'array' then 4 else 5 end ${dir}`,
        `case when jsonb_typeof(${x}) = 'number' then (${x} #>> '{}')::numeric end ${dir}`,
        `case when jsonb_typeof(${x}) = 'boolean' then (${x} #>> '{}')::boolean end ${dir}`,
        `case when jsonb_typeof(${x}) = 'string' then (${x} #>> '{}') end collate "C" ${dir}`
      );
    }
    parts.push(`id collate "C" ${orders.length ? orders[orders.length - 1].dir : "asc"}`);
    return parts.join(", ");
  }
  async get() {
    const params = [];
    const where = this._sql(params);
    if (!where) return new QuerySnapshot([]);
    const order = this._orderSql(params);
    const lim = this._l != null ? ` limit ${this._l}` : "";
    const r = await this._s.query(`select path, data, created_at, updated_at from docs where ${where} order by ${order}${lim}`, params);
    return new QuerySnapshot(r.rows.map((row) => new DocumentSnapshot(new DocumentReference(this._s, row.path), row.data, row)));
  }
  count() {
    return this.aggregate({ count: AggregateField.count() });
  }
  aggregate(spec) {
    const q = this;
    return {
      async get() {
        const params = [];
        const where = q._sql(params);
        const names = Object.keys(spec);
        const out = {};
        if (!where) {
          for (const n of names) out[n] = spec[n].op === "avg" ? null : 0;
          return { data: () => out };
        }
        const cols = names.map((n, i) => {
          const s = spec[n];
          if (s.op === "count") return `count(*) as c${i}`;
          params.push(fieldPath(s.field));
          const x = `data #> $${params.length}::text[]`;
          const num = `case when jsonb_typeof(${x}) = 'number' then (${x} #>> '{}')::numeric end`;
          return `${s.op === "sum" ? "coalesce(sum" : "(avg"}(${num})${s.op === "sum" ? ", 0)" : ")"} as c${i}`;
        });
        // A limit applies to the documents counted, as in Firestore
        const from = q._l != null ? `(select data from docs where ${where} limit ${q._l}) d` : `docs where ${where}`;
        const r = await q._s.query(`select ${cols.join(", ")} from ${from}`, params);
        names.forEach((n, i) => {
          const v = r.rows[0][`c${i}`];
          out[n] = v == null ? null : Number(v);
        });
        return { data: () => out };
      },
    };
  }
}

class CollectionReference extends Query {
  constructor(store, path) {
    super(store, path);
    this.path = path;
    this.id = path.slice(path.lastIndexOf("/") + 1);
  }
  doc(id) {
    const docId = id === undefined ? autoId() : String(id);
    if (!docId || docId.includes("/")) throw new Error(`Invalid document id: "${docId}"`);
    return new DocumentReference(this._s, `${this.path}/${docId}`);
  }
  async add(data) {
    const ref = this.doc();
    await ref.create(data);
    return ref;
  }
}

class WriteBatch {
  constructor(store) {
    this._s = store;
    this._ops = [];
  }
  set(ref, data, opts = {}) {
    this._ops.push({ ref, op: "set", data, merge: !!opts.merge });
    return this;
  }
  update(ref, data) {
    this._ops.push({ ref, op: "update", data });
    return this;
  }
  create(ref, data) {
    this._ops.push({ ref, op: "create", data });
    return this;
  }
  delete(ref) {
    this._ops.push({ ref, op: "delete" });
    return this;
  }
  commit() {
    return this._ops.length ? this._s._write(this._ops) : Promise.resolve([]);
  }
}

// ---- The store ------------------------------------------------------------------------
export const SCHEMA = `
create table if not exists docs (
  path text collate "C" primary key,
  coll text collate "C" not null,
  id text collate "C" not null,
  data jsonb not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists docs_coll_id on docs (coll, id);
create index if not exists docs_data on docs using gin (data jsonb_path_ops);
`;

export class Store {
  constructor(connectionString, { max = 20 } = {}) {
    this.pool = new pg.Pool({ connectionString, max, idleTimeoutMillis: 30000 });
    this.pool.on("error", (e) => console.error("Database connection error:", e.message));
    this.ready = this.pool.query(SCHEMA);
  }
  async query(sql, params) {
    await this.ready;
    return this.pool.query(sql, params);
  }
  settings() {}
  collection(path) {
    const p = cleanPath(path);
    if (p.split("/").length % 2 !== 1) throw new Error(`Not a collection path: ${p}`);
    return new CollectionReference(this, p);
  }
  doc(path) {
    const p = cleanPath(path);
    if (p.split("/").length % 2 !== 0) throw new Error(`Not a document path: ${p}`);
    return new DocumentReference(this, p);
  }
  batch() {
    return new WriteBatch(this);
  }
  async getAll(...refs) {
    if (!refs.length) return [];
    const r = await this.query("select path, data, created_at, updated_at from docs where path = any($1::text[])", [refs.map((x) => x.path)]);
    const by = new Map(r.rows.map((row) => [row.path, row]));
    return refs.map((ref) => new DocumentSnapshot(ref, by.get(ref.path)?.data, by.get(ref.path)));
  }
  // The document and everything under it (its sub-collections)
  async recursiveDelete(ref) {
    await this.query("delete from docs where path = $1 or starts_with(path, $2)", [ref.path, `${ref.path}/`]);
  }
  // All writes go through here: one transaction, each document locked while it changes
  async _write(ops) {
    await this.ready;
    const c = await this.pool.connect();
    try {
      await c.query("begin");
      const paths = [...new Set(ops.map((o) => o.ref.path))].sort();
      for (const p of paths) await c.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [p]);
      const r = await c.query("select path, data from docs where path = any($1::text[])", [paths]);
      const cur = new Map(r.rows.map((row) => [row.path, row.data]));
      const touched = new Set();
      for (const o of ops) {
        const p = o.ref.path;
        const has = cur.has(p) && cur.get(p) !== null;
        if (o.op === "delete") cur.set(p, null);
        else if (o.op === "create") {
          if (has) throw storeError(6, `Document already exists: ${p}`);
          cur.set(p, applySet({}, o.data, false));
        } else if (o.op === "update") {
          if (!has) throw storeError(5, `No document to update: ${p}`);
          cur.set(p, applyUpdate(cur.get(p), o.data));
        } else cur.set(p, applySet(has ? cur.get(p) : {}, o.data, o.merge));
        touched.add(p);
      }
      for (const p of touched) {
        const data = cur.get(p);
        const ref = new DocumentReference(this, p);
        if (data === null) await c.query("delete from docs where path = $1", [p]);
        else
          await c.query(
            `insert into docs (path, coll, id, data) values ($1, $2, $3, $4::jsonb)
             on conflict (path) do update set data = excluded.data, updated_at = now()`,
            [p, ref._coll, ref.id, JSON.stringify(data)]
          );
      }
      await c.query("commit");
      return ops.map(() => ({ writeTime: new Date() }));
    } catch (e) {
      await c.query("rollback").catch(() => {});
      throw e;
    } finally {
      c.release();
    }
  }
  // Bulk load used by the one-time move from Firestore (no per-document locks)
  async importRows(rows) {
    if (!rows.length) return;
    await this.ready;
    const vals = [];
    const params = [];
    for (const { path, data } of rows) {
      const ref = new DocumentReference(this, cleanPath(path));
      params.push(ref.path, ref._coll, ref.id, JSON.stringify(encode(data)));
      const n = params.length;
      vals.push(`($${n - 3}, $${n - 2}, $${n - 1}, $${n}::jsonb)`);
    }
    await this.pool.query(`insert into docs (path, coll, id, data) values ${vals.join(", ")} on conflict (path) do update set data = excluded.data, updated_at = now()`, params);
  }
  close() {
    return this.pool.end();
  }
}
