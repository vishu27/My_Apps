// Data quality check for generated records (code, not AI). Finds what the card forbids ("string",
// "test123" placeholders), schema violations, broken references and low variety. Safe problems are fixed
// in place (extra records trimmed, broken references re-pointed); the rest go back to Claude once.

// Not here on purpose: "None", "N/A", "TBD", "Bar", "Default" - realistic values for allergies, notes, rooms, venues.
const PLACEHOLDER = /^(string|text|test|test\s?\d+|testing|sample(\s?\d+)?|example|foo|baz|qux|foobar|lorem( ipsum.*)?|ipsum|dolor|todo|placeholder|null|undefined|xxx+|yyy+|asdf\w*|qwerty|abc|abc\s?123|123|test123|dummy|fake data|john doe|jane doe|user\s?\d+|item\s?\d+|name\s?\d+|value\s?\d+)$/i;
const LOREM = /\blorem ipsum\b|\bdolor sit amet\b/i;
const PLACEHOLDER_URL = /^https?:\/\/(www\.)?(example\.com|test\.com|foo\.(com|bar)|url\.com|website\.com)\/?$/i;
// Fields whose values should differ from record to record: identifiers OF THIS RECORD. "name", "email",
// "sku", "productName" on products, "fullName", "contactEmail" - but not a role or category: instructorName,
// ownerEmail, lastName, currencyCode, jobTitle repeat legitimately (one instructor teaches several courses).
const UNIQUE_SUFFIX = /^(.*?)_?(name|title|email|sku|code|slug|username|handle|isbn|phone|serial|vin|iban|barcode)$/i;
const SELF_PREFIX = new Set(["", "full", "display", "user", "legal", "contact", "work", "primary", "unique"]);
export function shouldBeUnique(name, singularName = "") {
  const m = String(name).match(UNIQUE_SUFFIX);
  if (!m) return false;
  if (m[1] && !/[a-z]$/.test(m[1]) && !name.includes("_")) return false; // "XName" etc.
  const prefix = m[1].replace(/_/g, "").toLowerCase();
  return SELF_PREFIX.has(prefix) || prefix === String(singularName).replace(/_/g, "").toLowerCase();
}

const isDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s + "T00:00:00Z")) && new Date(s + "T00:00:00Z").toISOString().startsWith(s);
const isDateTime = (s) => /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/.test(s) && !Number.isNaN(Date.parse(s));
const isEmail = (s) => /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(s);
const isUrl = (s) => { try { const u = new URL(s); return /^https?:$/.test(u.protocol); } catch { return false; } };

// Type check shared by the quality check and the API's request validation. Returns an error string or null.
export function checkValue(f, v, counts) {
  if (v === null || v === undefined) return f.required ? "is required" : null;
  switch (f.type) {
    case "string": case "text": return typeof v === "string" ? (v.trim() ? null : "is empty") : "must be a string";
    case "integer": return Number.isInteger(v) ? null : "must be an integer";
    case "number": return typeof v === "number" && Number.isFinite(v) ? null : "must be a number";
    case "boolean": return typeof v === "boolean" ? null : "must be true or false";
    case "date": return typeof v === "string" && isDate(v) ? null : "must be a date (YYYY-MM-DD)";
    case "datetime": return typeof v === "string" && isDateTime(v) ? null : "must be an ISO date-time";
    case "email": return typeof v === "string" && isEmail(v) ? null : "must be an email address";
    case "url": return typeof v === "string" && isUrl(v) ? null : "must be an http(s) URL";
    case "enum": return f.values.includes(v) ? null : `must be one of: ${f.values.join(", ")}`;
    case "ref": {
      if (!Number.isInteger(v)) return `must be the integer id of a ${f.ref} record`;
      if (counts && (v < 1 || v > counts[f.ref])) return `points to ${f.ref} #${v}, which doesn't exist`;
      return null;
    }
    default: return null;
  }
}

/**
 * @returns {{ issues: {resource, record?, field?, kind, message}[], fixes: {trimmed, references, selfRefs}, stats }}
 * Mutates `data`: trims extra records and re-points broken references (both reported in `fixes`).
 */
export function checkDataset(resources, data, count, { fixRefs = true } = {}) {
  const issues = [];
  const fixes = { trimmed: 0, references: 0, selfRefs: 0 };
  const add = (resource, kind, message, extra = {}) => issues.push({ resource, kind, message, ...extra });

  for (const r of resources) {
    if (!Array.isArray(data[r.name])) { data[r.name] = []; }
    if (data[r.name].length > count) { fixes.trimmed += data[r.name].length - count; data[r.name].length = count; }
  }
  const counts = Object.fromEntries(resources.map((r) => [r.name, data[r.name].length]));

  for (const r of resources) {
    const rows = data[r.name];
    if (rows.length < count) add(r.name, "count", `${r.name} has ${rows.length} records; ${count} are needed (generate ${count - rows.length} more, ids continue from ${rows.length + 1}).`);
    rows.forEach((row, i) => {
      for (const f of r.fields) {
        let v = row[f.name];
        // Broken reference: safe to repair in code (any existing parent is a valid, realistic choice).
        if (f.type === "ref" && v !== null && v !== undefined && fixRefs) {
          const n = counts[f.ref];
          if (f.ref === r.name && v === i + 1) { row[f.name] = f.required ? ((i + 1) % n) + 1 : null; fixes.selfRefs++; continue; }
          if (!Number.isInteger(v) || v < 1 || v > n) {
            if (n) { row[f.name] = ((i * 7 + 3) % n) + 1; fixes.references++; } else if (!f.required) { row[f.name] = null; fixes.references++; }
            continue;
          }
        }
        const err = checkValue(f, v, counts);
        if (err) { add(r.name, "invalid", `${r.name} #${i + 1}: ${f.name} ${err} (got ${JSON.stringify(v)?.slice(0, 40)}).`, { record: i + 1, field: f.name }); continue; }
        if (typeof v === "string" && ["string", "text", "email", "url"].includes(f.type)) {
          const t = v.trim();
          const words = (s) => s.replace(/[_\s-]+/g, "[\\s_-]*");
          const generic = new RegExp(`^(${words(r.singular)}|${words(r.label)}|${words(f.name)})\\s*#?\\d+$`, "i"); // "Product 3", "Order Item 3"
          if (PLACEHOLDER.test(t) || LOREM.test(t) || generic.test(t) || PLACEHOLDER_URL.test(t) || /^(test|user|foo|example)\d*@/i.test(t)) {
            add(r.name, "placeholder", `${r.name} #${i + 1}: ${f.name} is a placeholder ("${t.slice(0, 40)}").`, { record: i + 1, field: f.name });
          }
        }
      }
    });
    // Variety: unique-looking fields shouldn't repeat; free-text and numeric fields shouldn't be copies.
    if (rows.length >= 6) {
      for (const f of r.fields) {
        if (["enum", "boolean", "ref", "date"].includes(f.type)) continue;
        const vals = rows.map((x) => x[f.name]).filter((v) => v !== null && v !== undefined);
        if (vals.length < 6) continue;
        const keyed = vals.map((v) => (typeof v === "string" ? v.trim().toLowerCase() : v));
        const distinct = new Set(keyed).size;
        if (shouldBeUnique(f.name, r.singular) && distinct < vals.length) {
          const dupes = [...new Set(keyed.filter((v, i) => keyed.indexOf(v) !== i))].slice(0, 3);
          add(r.name, "duplicate", `${r.name}.${f.name} repeats values (${dupes.map((d) => JSON.stringify(d)).join(", ")}): it should be unique per record.`, { field: f.name });
        } else if (distinct === 1 || (f.type === "text" && distinct <= Math.max(2, Math.floor(vals.length / 8)))) {
          // Only copy-paste-level sameness: two currencies, durations of 15/30/60 or a few cities are legitimately repetitive.
          add(r.name, "variety", `${r.name}.${f.name} has only ${distinct} distinct values across ${vals.length} records: make them varied and realistic.`, { field: f.name });
        }
      }
    }
  }
  const stats = Object.fromEntries(resources.map((r) => [r.name, {
    records: data[r.name].length,
    nulls: data[r.name].reduce((n, row) => n + r.fields.filter((f) => row[f.name] === null).length, 0),
  }]));
  return { issues, fixes, stats };
}
