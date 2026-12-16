// Data-model handling (no AI): parse a user's JSON schema in several common shapes, normalise and
// validate any model (user's or Claude's), and derive the JSON Schemas / OpenAPI document from it.
//
// Normalised model:
//   { resources: [ { name: "products", label: "Products", singular: "product", description,
//                    fields: [ { name, type, required, description, values?: [...], ref?: "categories" } ] } ] }
//   type: string | text | integer | number | boolean | date | datetime | email | url | enum | ref
//   Every resource also gets an integer `id`, assigned by the server (never part of `fields`).

export class UserError extends Error {
  constructor(status, message, details) { super(message); this.status = status; this.details = details; }
}

export const TYPES = ["string", "text", "integer", "number", "boolean", "date", "datetime", "email", "url", "enum", "ref"];
export const LIMITS = { resources: 4, fields: 20, enumValues: 20, minRecords: 5, maxRecords: 30 };

// ---------------------------------------------------------------- names
const IRREGULAR = { bus: "buses", quiz: "quizzes", person: "people", child: "children", man: "men", woman: "women", mouse: "mice", goose: "geese", criterion: "criteria", datum: "data", medium: "media", status: "statuses", analysis: "analyses" };
const IRREGULAR_REV = Object.fromEntries(Object.entries(IRREGULAR).map(([s, p]) => [p, s]));
const UNCOUNTABLE = new Set(["equipment", "information", "news", "series", "species", "inventory", "staff", "feedback", "software", "data", "media"]);

export function plural(w) {
  const l = w.toLowerCase();
  if (UNCOUNTABLE.has(l) || IRREGULAR_REV[l]) return l;
  if (IRREGULAR[l]) return IRREGULAR[l];
  if (/s$/.test(l) && !/(ss|us|is)$/.test(l)) return l; // already plural ("order_items" stays as is)
  if (/[^aeiou]y$/.test(l)) return l.slice(0, -1) + "ies";
  if (/(s|x|z|ch|sh)$/.test(l)) return l + "es";
  return l + "s";
}
export function singular(w) {
  const l = w.toLowerCase();
  if (UNCOUNTABLE.has(l)) return l;
  if (IRREGULAR_REV[l]) return IRREGULAR_REV[l];
  if (/ies$/.test(l)) return l.slice(0, -3) + "y";
  if (/(sses|xes|zes|ches|shes)$/.test(l)) return l.slice(0, -2); // addresses, boxes, matches (but courses -> course)
  if (/ss$/.test(l)) return l;
  if (/s$/.test(l)) return l.slice(0, -1);
  return l;
}
// "Order Items" / "orderItems" / "order-items" -> "order_items" (URL-safe, lowercase)
export function slug(s) {
  return String(s).trim().replace(/([a-z0-9])([A-Z])/g, "$1_$2").replace(/[^A-Za-z0-9]+/g, "_").replace(/^_+|_+$/g, "").toLowerCase();
}
const titleCase = (s) => s.split(/[_\s-]+/).filter(Boolean).map((w) => w[0].toUpperCase() + w.slice(1)).join(" ");
const FIELD_NAME = /^[A-Za-z][A-Za-z0-9_]{0,40}$/; // no leading "_": those are query options (_sort, _page...)
// "category_id" / "categoryId" / "category" -> "category"
const refStem = (f) => f.replace(/(_id|Id|ID)$/, "").replace(/_/g, "").toLowerCase();

// ---------------------------------------------------------------- type words used in JSON inputs
function typeFromWord(word) {
  const w = String(word).trim().toLowerCase();
  if (/^(string|str|varchar|char|name|title)$/.test(w)) return { type: "string" };
  if (/^(text|longtext|description|markdown|paragraph)$/.test(w)) return { type: "text" };
  if (/^(int|integer|long|bigint|smallint|count|quantity)$/.test(w)) return { type: "integer" };
  if (/^(number|float|double|decimal|money|price|currency|real|numeric)$/.test(w)) return { type: "number" };
  if (/^(bool|boolean)$/.test(w)) return { type: "boolean" };
  if (/^date$/.test(w)) return { type: "date" };
  if (/^(datetime|date-time|timestamp|time)$/.test(w)) return { type: "datetime" };
  if (/^(email|e-mail)$/.test(w)) return { type: "email" };
  if (/^(url|uri|link|website)$/.test(w)) return { type: "url" };
  let m;
  if ((m = String(word).trim().match(/^(?:enum|oneof)\s*[:(]\s*(.+?)\)?$/i))) return { type: "enum", values: m[1].split(/[|,]/).map((v) => v.trim()).filter(Boolean) }; // keep the user's casing (USD, EUR)
  if ((m = String(word).trim().match(/^(?:ref|reference|fk|belongsto|belongs_to)\s*[:(]\s*([\w-]+)\)?$/i))) return { type: "ref", ref: m[1] };
  return null;
}

function fieldFromJsonSchemaProp(name, p) {
  if (Array.isArray(p.enum) && p.enum.length) return { name, type: "enum", values: p.enum.map(String) };
  const t = Array.isArray(p.type) ? p.type.find((x) => x !== "null") : p.type;
  const ref = p["x-ref"] || p.ref || (typeof p.$ref === "string" ? p.$ref.split("/").pop() : null);
  if (ref) return { name, type: "ref", ref };
  if (t === "string") {
    const f = { date: "date", "date-time": "datetime", email: "email", uri: "url", url: "url" }[p.format];
    return { name, type: f || (p.maxLength > 255 ? "text" : "string"), description: p.description };
  }
  if (t === "integer" || t === "number" || t === "boolean") return { name, type: t, description: p.description };
  return { name, type: "string", description: p.description };
}

// A field written as `"price": "number"`, `"status": ["a","b"]`, `"categoryId": "ref:categories"`,
// or `{ "type": "...", "required": false, ... }`.
function fieldFromValue(name, v) {
  if (typeof v === "string") {
    const optional = v.endsWith("?");
    const t = typeFromWord(optional ? v.slice(0, -1) : v);
    if (!t) throw new UserError(400, `Unknown type "${v}" for field "${name}". Use one of: ${TYPES.join(", ")} (or enum:a|b, ref:resource).`);
    return { name, required: !optional, ...t };
  }
  if (Array.isArray(v)) return { name, type: "enum", values: v.map(String) };
  if (v && typeof v === "object") {
    if (v.properties || v.$ref || v.format || v.enum) return fieldFromJsonSchemaProp(name, v);
    const t = v.type ? typeFromWord(v.type) : null;
    return { name, required: v.required !== false && v.optional !== true, description: v.description, ...(t || { type: "string" }),
      ...(Array.isArray(v.values || v.enum) ? { type: "enum", values: (v.values || v.enum).map(String) } : {}),
      ...(v.ref || v.references ? { type: "ref", ref: v.ref || v.references } : {}) };
  }
  throw new UserError(400, `Field "${name}" needs a type, e.g. "${name}": "string".`);
}

// ---------------------------------------------------------------- parsing user JSON
// Accepted shapes:
//   { "resources": [ { "name": "products", "fields": [ {name,type,...} ] | { "price": "number" } } ] }
//   { "Products": { "name": "string", "price": "number", "categoryId": "ref:categories" }, "Categories": {...} }
//   JSON Schema: { "properties": { "products": { "type": "array", "items": { "properties": {...}, "required": [...] } } } }
//                or { "$defs" / "definitions": { "Product": { "properties": {...} } } }
export function parseSchemaJson(obj) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) throw new UserError(400, "The JSON must be an object describing your resources.");
  let list = [];
  if (Array.isArray(obj.resources)) {
    list = obj.resources.map((r, i) => {
      if (!r || typeof r !== "object" || Array.isArray(r)) throw new UserError(400, `resources[${i}] must be an object like { "name": "products", "fields": {...} }.`);
      return { name: r.name, description: r.description, fields: toFields(r.fields, r.required) };
    });
  } else if (obj.$defs || obj.definitions || (obj.properties && Object.values(obj.properties).some((p) => p?.type === "array" || p?.items || p?.properties))) {
    const defs = obj.$defs || obj.definitions || {};
    const entries = Object.keys(defs).length ? Object.entries(defs) : Object.entries(obj.properties).map(([k, p]) => [k, p.items || p]);
    list = entries.map(([name, s]) => ({ name, description: s.description, fields: toFields(s.properties || {}, s.required) }));
  } else {
    list = Object.entries(obj).map(([name, fields]) => ({ name, fields: toFields(fields) }));
  }
  return list;

  function toFields(fields, required) {
    if (Array.isArray(fields)) return fields.map((f, i) => {
      if (typeof f === "string") return { name: f, type: "string" };
      if (!f || typeof f !== "object" || Array.isArray(f)) throw new UserError(400, `Field #${i + 1} must be a name or an object like { "name": "price", "type": "number" }.`);
      return { ...f, ...(f.type ? typeFromWord(f.type) || {} : {}), name: f.name };
    });
    if (fields && typeof fields === "object") {
      return Object.entries(fields).map(([k, v]) => {
        const f = fieldFromValue(k, v);
        if (Array.isArray(required)) f.required = required.includes(k);
        return f;
      });
    }
    throw new UserError(400, "Each resource needs its fields, e.g. { \"name\": \"string\", \"price\": \"number\" }.");
  }
}

// ---------------------------------------------------------------- normalise + validate
// strict: user input (errors are reported); lenient: Claude's design (fixable problems become warnings).
export function normalizeModel(rawResources, { strict = true } = {}) {
  const warnings = [];
  const fail = (msg) => { if (strict) throw new UserError(400, msg); warnings.push(msg); };
  if (!Array.isArray(rawResources) || !rawResources.length) throw new UserError(400, "Describe at least one resource (e.g. Products with name and price).");
  if (rawResources.length > LIMITS.resources) {
    fail(`At most ${LIMITS.resources} resources are supported (got ${rawResources.length}); keeping the first ${LIMITS.resources}.`);
    rawResources = rawResources.slice(0, LIMITS.resources);
  }

  const resources = [];
  for (const r of rawResources) {
    const name = plural(slug(r.name || ""));
    if (!name || !/^[a-z][a-z0-9_]{0,40}$/.test(name)) { fail(`"${r.name}" isn't a usable resource name (letters, numbers, underscores).`); continue; }
    if (resources.some((x) => x.name === name)) { fail(`Resource "${name}" is defined twice.`); continue; }
    if (["api", "__"].includes(name)) { fail(`"${name}" is reserved.`); continue; }
    resources.push({ name, label: r.label || titleCase(name), singular: r.singular ? slug(r.singular) : singular(name), description: String(r.description || "").slice(0, 300), rawFields: Array.isArray(r.fields) ? r.fields : [] });
    if (!Array.isArray(r.fields) && r.fields != null) fail(`Fields of "${name}" must be a list of {name, type} objects.`);
  }
  if (!resources.length) throw new UserError(400, "No usable resources were found.");

  const byStem = new Map(resources.flatMap((r) => [[r.name.replace(/_/g, ""), r.name], [r.singular.replace(/_/g, ""), r.name]]));
  const findResource = (n) => byStem.get(slug(n).replace(/_/g, "")) || byStem.get(singular(slug(n)).replace(/_/g, "")) || byStem.get(plural(slug(n)).replace(/_/g, ""));

  for (const r of resources) {
    const fields = [];
    for (const f0 of r.rawFields) {
      const f = { ...f0 };
      const name = String(f.name || "").trim();
      if (!FIELD_NAME.test(name)) { fail(`${r.name}: "${name}" isn't a valid field name.`); continue; }
      if (/^id$/i.test(name)) continue; // the server owns `id`
      if (fields.some((x) => x.name.toLowerCase() === name.toLowerCase())) { fail(`${r.name}: field "${name}" appears twice.`); continue; }
      let type = TYPES.includes(f.type) ? f.type : (typeFromWord(f.type || "")?.type || null);
      if (!type) { fail(`${r.name}.${name}: unknown type "${f.type}".`); type = "string"; }
      const out = { name, type, required: f.required !== false, description: String(f.description || "").slice(0, 200) };

      if (type === "enum") {
        const values = [...new Set((f.values || f.enum_values || f.enum || []).map((v) => String(v).trim()).filter(Boolean))];
        if (values.length < 2) { fail(`${r.name}.${name}: an enum needs at least 2 values.`); out.type = "string"; }
        else out.values = values.slice(0, LIMITS.enumValues);
      }
      // A reference: explicit, or inferred from a name like categoryId / supplier_id.
      const explicitRef = f.ref || (type === "ref" ? "" : null);
      if (type === "ref" || explicitRef) {
        const target = findResource(f.ref || refStem(name));
        if (!target) { fail(`${r.name}.${name}: references "${f.ref || refStem(name)}", which isn't one of your resources.`); out.type = "integer"; }
        else { out.type = "ref"; out.ref = target; if (target === r.name) out.required = false; } // e.g. managerId: the top record has none
      } else if (/(_id|Id)$/.test(name) && ["integer", "string"].includes(type)) {
        const target = findResource(refStem(name));
        if (target) { out.type = "ref"; out.ref = target; }
      }
      fields.push(out);
    }
    if (fields.length > LIMITS.fields) { fail(`${r.name}: at most ${LIMITS.fields} fields (got ${fields.length}).`); fields.length = LIMITS.fields; }
    if (!fields.length) fail(`${r.name} has no fields.`);
    r.fields = fields;
    delete r.rawFields;
  }
  // Records are generated parents-first, and a reference cycle of required fields can't be satisfied.
  const order = topoOrder(resources);
  if (!order) {
    for (const r of resources) for (const f of r.fields) if (f.type === "ref" && f.required) { f.required = false; }
    warnings.push("The resources reference each other in a loop, so those references were made optional.");
  }
  return { resources: (order || resources.map((r) => r.name)).map((n) => resources.find((r) => r.name === n)), warnings };
}

// Parents before children (references only to earlier resources). null if there's a required cycle.
function topoOrder(resources) {
  const deps = new Map(resources.map((r) => [r.name, new Set(r.fields.filter((f) => f.type === "ref" && f.required && f.ref !== r.name).map((f) => f.ref))]));
  const out = [];
  while (out.length < resources.length) {
    const next = resources.find((r) => !out.includes(r.name) && [...deps.get(r.name)].every((d) => out.includes(d)));
    if (!next) return null;
    out.push(next.name);
  }
  return out;
}

// ---------------------------------------------------------------- JSON Schema for one record / all records
function fieldJsonSchema(f) {
  const base = {
    string: { type: "string" }, text: { type: "string" }, integer: { type: "integer" }, number: { type: "number" },
    boolean: { type: "boolean" }, date: { type: "string", format: "date" }, datetime: { type: "string", format: "date-time" },
    email: { type: "string", format: "email" }, url: { type: "string", format: "uri" },
    enum: { type: "string", enum: f.values }, ref: { type: "integer" },
  }[f.type];
  return f.required ? base : { anyOf: [base, { type: "null" }] };
}

export function recordSchema(resource) {
  return {
    type: "object", additionalProperties: false,
    required: resource.fields.map((f) => f.name),
    properties: Object.fromEntries(resource.fields.map((f) => [f.name, fieldJsonSchema(f)])),
  };
}

// Structured-output schema for the whole dataset (one array per resource). Item counts can't be
// enforced by the schema, so the quality check counts them.
export function datasetSchema(resources) {
  return {
    type: "object", additionalProperties: false,
    required: resources.map((r) => r.name),
    properties: Object.fromEntries(resources.map((r) => [r.name, { type: "array", items: recordSchema(r) }])),
  };
}

// ---------------------------------------------------------------- OpenAPI 3 (for frontend devs / Postman import)
export function openApi(resources, baseUrl) {
  const comp = {};
  for (const r of resources) {
    const props = { id: { type: "integer", readOnly: true } };
    for (const f of r.fields) {
      const s = { ...fieldJsonSchema({ ...f, required: true }) };
      if (f.description) s.description = f.description;
      if (f.type === "ref") s.description = `${f.description ? f.description + " " : ""}References ${f.ref}.id`;
      props[f.name] = f.required ? s : { ...s, nullable: true };
    }
    const Name = titleCase(r.singular).replace(/\s/g, "");
    comp[Name] = { type: "object", properties: props, required: ["id", ...r.fields.filter((f) => f.required).map((f) => f.name)] };
    comp[`${Name}Input`] = { type: "object", properties: Object.fromEntries(Object.entries(props).filter(([k]) => k !== "id")), required: r.fields.filter((f) => f.required).map((f) => f.name) };
  }
  const paths = {};
  const err = { description: "Error", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } };
  for (const r of resources) {
    const Name = titleCase(r.singular).replace(/\s/g, "");
    const one = { $ref: `#/components/schemas/${Name}` };
    const idParam = { name: "id", in: "path", required: true, schema: { type: "integer" } };
    paths[`/api/${r.name}`] = {
      get: { tags: [r.label], summary: `List ${r.label.toLowerCase()}`, parameters: [
        { name: "q", in: "query", schema: { type: "string" }, description: "Full-text search" },
        { name: "_sort", in: "query", schema: { type: "string" } }, { name: "_order", in: "query", schema: { type: "string", enum: ["asc", "desc"] } },
        { name: "_page", in: "query", schema: { type: "integer" } }, { name: "_limit", in: "query", schema: { type: "integer" } },
      ], responses: { 200: { description: "OK (total in X-Total-Count)", content: { "application/json": { schema: { type: "array", items: one } } } } } },
      post: { tags: [r.label], summary: `Create a ${r.singular}`, requestBody: { required: true, content: { "application/json": { schema: { $ref: `#/components/schemas/${Name}Input` } } } },
        responses: { 201: { description: "Created", content: { "application/json": { schema: one } } }, 422: err } },
    };
    paths[`/api/${r.name}/{id}`] = {
      get: { tags: [r.label], summary: `Get a ${r.singular}`, parameters: [idParam], responses: { 200: { description: "OK", content: { "application/json": { schema: one } } }, 404: err } },
      patch: { tags: [r.label], summary: `Update a ${r.singular}`, parameters: [idParam], requestBody: { required: true, content: { "application/json": { schema: { $ref: `#/components/schemas/${Name}Input` } } } },
        responses: { 200: { description: "OK", content: { "application/json": { schema: one } } }, 404: err, 422: err } },
      delete: { tags: [r.label], summary: `Delete a ${r.singular}`, parameters: [idParam, { name: "cascade", in: "query", schema: { type: "boolean" } }],
        responses: { 200: { description: "Deleted" }, 404: err, 409: err } },
    };
  }
  comp.Error = { type: "object", properties: { error: { type: "string" }, details: { type: "array", items: { type: "object" } } } };
  return { openapi: "3.0.3", info: { title: "Mock API", version: "1.0.0", description: "Generated by the Instant Mock API & Fake Data Generator." }, servers: [{ url: baseUrl }], paths, components: { schemas: comp } };
}
