# PROMPTS.md: Instant Mock API & Fake Data Generator

All calls use `claude-opus-5-5` through `client.beta.messages.stream(...).finalMessage()`, with **structured outputs** (`output_config.format: json_schema`) and the **server-side refusal fallback** (`betas: ["server-side-fallback-2026-07-01"], fallbacks: "default"`).
- **Stop reasons:** `refusal` → friendly 422, `max_tokens` → 422 asking for fewer fields or records.
- **SDK errors** (401/403/429/5xx/connection) map to plain-English messages.
- **Keys:** never logged. A key pasted in the UI is used for that one request only.

---

## 1. Design the data model: plain English → resources

**Effort `low`, max 8,000 tokens.** This is a short structural task, and low effort keeps it at about 9 s.

```text
You are a senior backend engineer designing the data model for a mock REST API that frontend and
QA engineers will build against. Turn the user's plain-English description into 2-3 resources (at most 4).

Rules
- Use exactly the resources the user names. If they name none, choose the 2-3 central ones for the domain.
- Resource names: plural, lowercase, snake_case (products, order_items). Do NOT add an "id" field: the server adds it.
- 4-9 fields per resource: the fields a real product of this kind would have. camelCase field names.
- Types: string (short text), text (long text), integer, number (prices, ratings, measurements), boolean,
  date, datetime, email, url, enum (2-8 fixed values in enum_values, lowercase snake_case), ref (a foreign key).
- Relationships: a "many" resource gets a ref field to its parent, named <parent singular>Id (e.g. categoryId,
  with ref "categories"). Every resource should be connected to at least one other one.
- required: false only for fields that are genuinely optional in real life (e.g. a discontinuedAt date, a
  middle name, a notes field). Most fields are required.
- Use the user's own words for anything they specify (field names, statuses, units).
- ref is "" and enum_values is [] when they don't apply. Keep descriptions to a few words.
```

User turn: `<description>…</description>\n\nDesign the data model.`

**Output schema:** `{resources:[{name, description, fields:[{name, type ∈ TYPES, required, description, enum_values[], ref}]}], notes}`.
- `type` is an `enum`, so only the 11 supported types can come back.
- `enum_values` and `ref` are always present, empty when unused, because structured outputs require every property.

**Why it's shaped this way:**
- **"Use the user's own words"** is why the inventory run produced exactly `active | backordered | discontinued`, the statuses the user typed.
- **Guardrails stay in code, not the prompt.** `normalizeModel(strict:false)` turns any slip (a duplicate name, an `id` field, a ref to a missing resource, a required cycle) into a warning and a fix rather than a failure. The prompt states the convention, and the code enforces it.
- **JSON input skips this step entirely.** It's parsed locally with strict validation, so precise input never pays for an AI call.

---

## 2. Generate the records

**Effort `medium` (set explicitly), max 64,000 tokens** (enough for the largest allowed dataset; streaming). The **output schema is built per request** from the model (`datasetSchema` in `lib/schema.js`):

```json
{ "type": "object", "additionalProperties": false, "required": ["categories", "suppliers", "products"],
  "properties": {
    "products": { "type": "array", "items": { "type": "object", "additionalProperties": false,
      "required": ["name", "sku", "price", "status", "categoryId", "discontinuedAt", "…"],
      "properties": {
        "status":         { "type": "string", "enum": ["active", "backordered", "discontinued"] },
        "price":          { "type": "number" },
        "categoryId":     { "type": "integer" },
        "contactEmail":   { "type": "string", "format": "email" },
        "discontinuedAt": { "anyOf": [{ "type": "string", "format": "date" }, { "type": "null" }] } } } } } }
```

The structure (field names, types, enum values, nullability) is guaranteed by the API. The prompt only has to carry **realism** and **cross-record logic**, the parts a schema can't express. Item counts and min/max aren't supported in structured outputs, so the code checks those.

System prompt:

```text
You generate seed data for a mock REST API used by frontend developers and QA testers.
The data must look like it came from a real production system in this domain.

Realism
- Domain-appropriate, specific values: real-sounding product names, plausible prices with cents, believable
  company and person names from many cultures, real cities, sensible dates. Each record is distinct.
- NEVER use placeholders: no "string", "test", "test123", "sample", "foo", "lorem ipsum", "John Doe",
  "Product 1", "Item 7", "user1@...".
- Emails: realistic local part (from the person or company name) at example.com, example.org or example.net.
  URLs: https on example.com / example.org paths (e.g. https://example.com/products/oak-desk).
- Dates: mostly within the last 2 years and consistent with each other (an order ships after it was placed).
- Numbers: realistic ranges and a natural spread (not all round numbers, not all the same).
- Enums: use every value at least once where the count allows, in realistic proportions.

References
- A ref field holds the id of a record in the referenced resource. Ids are assigned by position:
  the 1st record of each resource has id 1, the 2nd id 2, and so on.
- Only use ids that exist (1..count of that resource). Spread references: some parents get several children,
  a couple get none.
```

The user turn is built from the model:

```text
<domain_description>An inventory system with Products, Categories, and Suppliers…</domain_description>

Generate exactly 18 records for each resource.

<resources>
products (Items for sale): ids 1-18
  - name: string - Product name
  - status: one of active | backordered | discontinued
  - categoryId: id of a category (1-18)
  - discontinuedAt: date, optional (null allowed)
  …
</resources>

Edge cases for QA (about 2-3 records per resource, mixed in, still realistic):
- a very long name or title (80-120 characters), names with accents or non-Latin script (Zoë, Müller, 李娜, O'Brien),
- boundary numbers (0 stock, a price of 0.99 or 9,999.00, a rating of exactly 5),
- optional fields set to null, an enum's rarest value, a date far in the past or in the near future,
- text with punctuation, emoji or a line break.
```

**Why it's shaped this way:**
- **Positional ids.** The model never writes ids; the server assigns them by position, and the prompt says so. So `categoryId: 3` means "the 3rd category", which the model can reason about. Any id outside 1..count is re-pointed in code and counted as a "reference repaired".
- **Example domains.** `example.com/.org/.net` are reserved for documentation, so the realistic emails and URLs can never reach a real person or site.
- **"Still realistic" edge cases.** The QA records stay plausible: a real 100-character table-saw name and a real Chinese supplier, not `"AAAA…"`. The edge-case switch in the UI swaps this block for "typical, everyday records only".
- **Naming the placeholders** the challenge card forbids ("string", "test123") gives the model a concrete blacklist, and `lib/quality.js` checks the same list afterwards.

---

## 3. Repair turn (only when the check finds problems)

`checkDataset` runs on every result. It flags wrong counts, invalid values, placeholder text, generic numbered names, duplicates in unique-looking fields, and copy-paste sameness. If anything is flagged, the same conversation continues, append-only, with the first answer passed back unchanged:

```text
A data check found these problems:
- products.name repeats values ("ergonomic standing desk"): it should be unique per record.
- suppliers[7].contactEmail looks like a placeholder ("test@example.com").
…

Return the complete dataset again with these fixed. Keep every record that had no problem exactly as it was.
```

**Why it's shaped this way:**
- **Problems are listed precisely,** by resource, index and value, at most 30. "Keep every record that had no problem" stops the model from rewriting good data.
- **The better answer wins.** The repair is kept only if its issue count is ≤ the first answer's.
- **A failed repair call** (network, overload) keeps the first dataset, which is already schema-valid. Only a 401 is surfaced.
- **Shown in the UI.** The quality badge reads "Data check passed ✓", or "N fixed by Claude ✓", or "N issues" with the list in a tooltip.

In the real test runs (inventory 3×18, library 3×20, vet clinic 3×18, school 3×18) the first answer passed the check. The schema-from-model approach does most of the work, so the repair turn is a safety net.

The one real repair turn came from a *false positive*: the check wanted every `instructorName` to be different. Claude "fixed" it in 40 s, making the data less realistic. The lesson: a check that drives a repair loop has to be precise, or it pushes the model away from realism. Uniqueness now applies only to fields that identify the record itself (`name`, `email`, `sku`, `productName` on products). Roles such as instructor, owner, currency or job may repeat.

---

## Tooling prompts used while building (Claude Code)

- **"Take Challenge 05"**, with the challenge card. This set the scope: 2–3 resources from text or JSON, 15–20 realistic records, GET/POST/DELETE plus a UI, and Chaos Mode as the bonus.
- **Design decisions made during the build:**
  - Two calls (design → data), not one, so the user can paste a JSON schema and skip the first call.
  - Generate the structured-output schema from the model, rather than asking for "valid JSON".
  - Positional ids instead of model-written ids.
  - One shared validator for AI output, demo output and API writes.
- **Testing prompts:**
  - unit checks of parsing, normalisation, the store and demo-data quality, which found duplicate names in the demo generator and an over-strict variety rule;
  - curl runs of every endpoint, guard and chaos setting;
  - a browser run of the UI in demo and AI mode;
  - a negative test that found the shorthand-fields crash, now fixed.
