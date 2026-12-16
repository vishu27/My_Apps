// In-memory data store behind the mock API: CRUD with validation against the model, filtering,
// search, sorting, paging, _expand for references, and safe deletes (409 unless ?cascade=true).

import { checkValue } from "./quality.js";
import { UserError, singular } from "./schema.js";

const clone = (x) => structuredClone(x);

export class Store {
  constructor() { this.resources = []; this.data = {}; this.seed = null; this.nextId = {}; this.version = 0; }

  load(resources, data) {
    this.resources = resources;
    this.data = {};
    for (const r of resources) this.data[r.name] = (data[r.name] || []).map((row, i) => ({ id: i + 1, ...row, id: i + 1 }));
    this.seed = clone(this.data);
    this.reindex();
  }
  reset() { if (!this.seed) return; this.data = clone(this.seed); this.reindex(); }
  reindex() { for (const r of this.resources) this.nextId[r.name] = Math.max(0, ...this.data[r.name].map((x) => x.id)) + 1; this.version++; }
  snapshot() { return { resources: this.resources, data: this.data }; }

  resource(name) {
    const r = this.resources.find((x) => x.name === name);
    if (!r) throw new UserError(404, `Unknown resource "${name}".`, this.resources.length ? [{ available: this.resources.map((x) => `/api/${x.name}`) }] : undefined);
    return r;
  }
  find(name, id) {
    const r = this.resource(name);
    const row = /^[1-9]\d{0,8}$/.test(String(id)) ? this.data[name].find((x) => x.id === Number(id)) : null; // not "0x1", "1.0", " 1"
    if (!row) throw new UserError(404, `${r.singular.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase())} #${id} not found.`);
    return { r, row };
  }

  // GET /api/:resource?field=value&field_gte=..&field_lte=..&field_like=..&q=..&_sort=&_order=&_page=&_limit=&_expand=
  list(name, query, rows = null) {
    const r = this.resource(name);
    rows = rows || this.data[name];
    const fields = new Map(r.fields.map((f) => [f.name, f]));
    fields.set("id", { name: "id", type: "integer" });
    for (const [key, raw] of query) {
      if (key.startsWith("_") || key === "q") continue;
      const m = fields.has(key) ? [key, key, ""] : key.match(/^(.+?)(_gte|_lte|_ne|_like)?$/); // exact field name wins (e.g. "time_ne")
      const f = fields.get(m[1]);
      if (!f) throw new UserError(400, `Unknown filter "${key}". Fields: id, ${r.fields.map((x) => x.name).join(", ")}.`);
      const op = m[2] || "";
      const want = coerce(f, raw);
      rows = rows.filter((row) => {
        const v = row[f.name];
        if (op === "_like") return v !== null && String(v).toLowerCase().includes(String(raw).toLowerCase());
        if (op === "_gte") return v !== null && v >= want;
        if (op === "_lte") return v !== null && v <= want;
        if (op === "_ne") return !same(v, want);
        return same(v, want);
      });
    }
    const q = query.get("q");
    if (q) {
      const needle = q.toLowerCase();
      rows = rows.filter((row) => r.fields.some((f) => typeof row[f.name] === "string" && row[f.name].toLowerCase().includes(needle)));
    }
    const sort = query.get("_sort");
    if (sort) {
      if (!fields.has(sort)) throw new UserError(400, `Can't sort by "${sort}".`);
      const dir = /^desc$/i.test(query.get("_order") || "") ? -1 : 1;
      rows = [...rows].sort((a, b) => {
        const x = a[sort] ?? null, y = b[sort] ?? null;
        if (x === y) return 0;
        if (x === null) return 1; // nulls last in both directions
        if (y === null) return -1;
        if (typeof x === "string" && typeof y === "string") return dir * collator.compare(x, y); // "apple" < "Banana"
        return x > y ? dir : -dir;
      });
    }
    const total = rows.length;
    const limit = query.has("_limit") ? clampInt(query.get("_limit"), 1, 1000, "_limit") : null;
    const page = query.has("_page") ? clampInt(query.get("_page"), 1, 100000, "_page") : 1;
    if (limit) rows = rows.slice((page - 1) * limit, page * limit);
    else if (query.has("_page")) rows = rows.slice((page - 1) * 10, page * 10); // json-server style default page size
    return { items: rows.map((row) => this.expand(r, row, query.getAll("_expand"))), total };
  }

  get(name, id, query) { const { r, row } = this.find(name, id); return this.expand(r, row, query?.getAll("_expand") || []); }

  // /api/categories/3/products -> products whose ref to categories is 3
  // Every ref to the parent counts (messages with senderId OR recipientId = 1).
  children(parentName, id, childName, query) {
    const { row: parent } = this.find(parentName, id);
    const child = this.resource(childName);
    const refs = child.fields.filter((x) => x.type === "ref" && x.ref === parentName);
    if (!refs.length) throw new UserError(404, `${child.label} don't reference ${parentName}.`);
    const rows = this.data[childName].filter((c) => refs.some((f) => c[f.name] === parent.id) && !(childName === parentName && c.id === parent.id));
    return this.list(childName, query, rows);
  }

  // _expand=category (or categoryId) embeds the referenced record.
  expand(r, row, wanted) {
    if (!wanted.length) return row;
    const out = { ...row };
    for (const w of wanted.flatMap((x) => x.split(","))) {
      const f = r.fields.find((x) => x.type === "ref" && (x.name === w || x.name.replace(/(_id|Id)$/, "") === w || singular(x.ref) === w));
      if (!f) throw new UserError(400, `Can't expand "${w}": it isn't a reference field of ${r.name}.`);
      out[expandKey(r, f)] = this.data[f.ref].find((x) => x.id === row[f.name]) || null;
    }
    return out;
  }

  validate(r, body, { partial = false } = {}) {
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new UserError(400, "Send a JSON object.");
    const details = [];
    const known = new Set(r.fields.map((f) => f.name));
    for (const k of Object.keys(body)) if (k !== "id" && !known.has(k)) details.push({ field: k, message: "is not a field of this resource" });
    const counts = Object.fromEntries(this.resources.map((x) => [x.name, Infinity]));
    for (const f of r.fields) {
      if (partial && !(f.name in body)) continue;
      const err = checkValue(f, body[f.name], counts);
      if (err) { details.push({ field: f.name, message: err }); continue; }
      if (f.type === "ref" && body[f.name] !== null && body[f.name] !== undefined && !this.data[f.ref].some((x) => x.id === body[f.name])) {
        details.push({ field: f.name, message: `points to ${f.ref} #${body[f.name]}, which doesn't exist` });
      }
    }
    if (details.length) throw new UserError(422, "Validation failed.", details);
  }

  create(name, body) {
    const r = this.resource(name);
    this.validate(r, body);
    const row = { id: this.nextId[name]++ };
    for (const f of r.fields) row[f.name] = body[f.name] ?? null;
    this.data[name].push(row); this.version++;
    return row;
  }

  // PUT: full replacement (every required field must be sent); omitted optional fields become null.
  replace(name, id, body) {
    const { r, row } = this.find(name, id);
    this.validate(r, body);
    for (const f of r.fields) row[f.name] = body[f.name] ?? null;
    this.version++;
    return row;
  }

  update(name, id, body) {
    const { r, row } = this.find(name, id);
    this.validate(r, body, { partial: true });
    for (const f of r.fields) if (f.name in body) row[f.name] = body[f.name];
    this.version++;
    return row;
  }

  // Deleting a parent that required children point to: 409 with the list, unless cascade=true.
  // Optional references to it are set to null.
  remove(name, id, { cascade = false } = {}) {
    const { row } = this.find(name, id);
    const dependents = [];
    for (const r of this.resources) for (const f of r.fields) {
      if (f.type !== "ref" || f.ref !== name) continue;
      for (const child of this.data[r.name]) if (child[f.name] === row.id && !(r.name === name && child.id === row.id)) dependents.push({ resource: r.name, id: child.id, field: f.name, required: f.required });
    }
    const blocking = dependents.filter((d) => d.required);
    if (blocking.length && !cascade) {
      throw new UserError(409, `${blocking.length} record(s) still reference this one. Delete them first, or add ?cascade=true.`, blocking.slice(0, 20).map(({ resource, id }) => ({ resource, id })));
    }
    let cascaded = 0, nulled = 0;
    for (const d of dependents) {
      if (d.required) { cascaded += this.removeRecursive(d.resource, d.id); }
      else { const c = this.data[d.resource].find((x) => x.id === d.id); if (c) { c[d.field] = null; nulled++; } }
    }
    this.data[name] = this.data[name].filter((x) => x.id !== row.id);
    this.version++;
    return { deleted: row, cascaded, nulled };
  }
  removeRecursive(name, id) {
    if (!this.data[name].some((x) => x.id === id)) return 0;
    const { cascaded } = this.remove(name, id, { cascade: true });
    return 1 + cascaded;
  }
}

const collator = new Intl.Collator("en", { sensitivity: "base", numeric: true });

// Where _expand puts the parent: "categoryId" -> "category". Never over a real field (a ref named "category",
// or a separate "category" text field): then "categoryRecord".
function expandKey(r, f) {
  const taken = new Set(r.fields.map((x) => x.name));
  const stem = f.name.replace(/(_id|Id)$/, "");
  return [stem, singular(f.ref), `${stem}Record`].find((k) => k && !taken.has(k)) || `_${f.name}`;
}

function coerce(f, raw) {
  if (raw === "null") return null; // ?discontinuedAt=null, ?price=null
  if (["integer", "number", "ref"].includes(f.type)) { const n = Number(raw); if (Number.isNaN(n)) throw new UserError(400, `Filter ${f.name} needs a number.`); return n; }
  if (f.type === "boolean") return /^(true|1|yes)$/i.test(raw);
  return raw;
}
const same = (v, want) => (typeof v === "string" && typeof want === "string" ? v.toLowerCase() === want.toLowerCase() : v === want);
function clampInt(v, min, max, name) {
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw new UserError(400, `${name} must be a whole number from ${min} to ${max}.`);
  return n;
}
