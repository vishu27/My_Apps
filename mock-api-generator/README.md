# Instant Mock API & Fake Data Generator

**AI Build Challenge 05.** Describe your data in plain English, for example *"An inventory system with Products, Categories, and Suppliers"*. In under a minute you get realistic records and a working local REST API that a frontend can call: GET, POST, PATCH and DELETE, with validation, relationships, filtering and paging. A **Chaos Mode** injects slow responses and 500/429 errors, so you can test loading and error states.

```
npm install
npm start            # http://localhost:8791   (or double-click start.cmd)
```

- **AI mode:** set `ANTHROPIC_API_KEY` before starting, or paste a key into the UI's "API key" box. A key pasted there goes only to this local server and is kept in the tab's session storage.
- **Demo mode:** without a key the app still works, clearly labelled, using built-in templates and a seeded fake-data generator.

## How it works

```
 plain English ──► 1. DESIGN (Claude, structured output) ──► data model: resources, typed fields, enums, refs
 or JSON schema ─► parsed locally, no AI needed ─────────────┘        │
                                                                      ▼
                     2. GENERATE (Claude, JSON schema built from the model) ──► 15–20 records per resource
                                                                      │
                     3. CHECK in code: types · placeholders ("test123", lorem, "Product 3") · duplicates
                        · broken refs (auto-repointed) · count · variety ──► issues? one repair turn
                                                                      │
                     4. SERVE  /api/<resource>  in memory, validated, with Chaos Mode and a live request log
```

| Step | What makes it reliable |
|---|---|
| Design | Claude returns a fixed JSON shape (structured outputs). Code then normalises it: plural snake_case names, the server-owned `id` field removed, `categoryId` inferred as a ref, self-refs and required cycles made optional, resources sorted so parents come first. |
| Generate | The output schema is **generated from the model itself**: each resource is an array of objects with exact field names, `enum` values, `format: email/uri/date/date-time`, and `anyOf null` for optional fields. Claude cannot invent fields or statuses. |
| Check | `lib/quality.js` validates every value with the same function the API uses for POST bodies. It catches placeholder text, generic names, duplicates in fields that identify the record (`name`, `email`, `sku`, `productName` on products; a role like `instructorName` or `ownerEmail` may repeat) and copy-paste sameness. If issues remain, Claude gets **one repair turn in the same conversation**, with the exact problems listed. The repair is kept only if it has no more issues than the first answer. |
| Serve | `lib/store.js` keeps the data in memory and validates writes (types, enums, refs that must exist, unknown fields). It answers 409 when deleting a record others depend on, unless you add `?cascade=true`. Optional refs are set to null. **Reset data** restores the generated set. |

## The mock API

| Request | Result |
|---|---|
| `GET /api` | Index of resources and endpoints |
| `GET /api/products` | List, with an `X-Total-Count` header |
| `GET /api/products?status=active&price_gte=100&q=desk&_sort=price&_order=desc&_page=2&_limit=5` | Filters: `field=`, `_gte` / `_lte` / `_ne` / `_like`, full-text `q`, sort, page |
| `GET /api/products/1?_expand=category` | Embeds the parent record |
| `GET /api/categories/2/products` | Nested children |
| `POST /api/products` | 201 + `Location`; 422 with per-field `details` if invalid |
| `PATCH /api/products/1` | Partial update, validated |
| `PUT /api/products/1` | Full replacement: every required field must be sent, omitted optional fields become null |
| `DELETE /api/products/1` | 200 with the deleted record; 409 if others depend on it; `?cascade=true` |

- **CORS:** pages on *any localhost port* (your React or Vue dev server) may call `/api/*`. Other websites get 403.
- **Control API:** `/__/api/*` (generate, chaos, log) accepts same-origin requests only, because it can spend API credit.
- **Persistence:** the last generated seed is saved to `data/seed.json` (gitignored) and restored on restart.
- **Downloads:** an OpenAPI 3 spec (`/__/api/openapi.json`) and `db.json` export buttons.

**Chaos Mode (bonus).**
- Delay rate (500 ms up to 5 s) and error rate, with 500, 429 + `Retry-After: 2`, and 503 to choose from.
- Applies to `/api/*` only. Every affected response carries `X-Mock-Chaos: delay 1816ms, error 500`.
- Skip it for a single request with `?_chaos=off` or the header `X-Mock-Chaos: off`.

**Input formats:**
- **Plain English:** Claude designs the model.
- **Shorthand JSON:** see `samples/shorthand.json`. Types like `"enum:italian|japanese"`, `"ref:restaurants"`, `"url?"` (the `?` means optional).
- **JSON Schema:** see `samples/library.schema.json`. Uses `$defs` / `definitions` / `properties`, `format`, `enum`, `["string","null"]`.
- **`{resources:[{name, fields}]}`:** the app's own format.

## Test results (real runs, 16 Dec 2026)

**AI mode** (`claude-opus-5-5`, server-side refusal fallback enabled):

| Input | Model designed | Records | Time | Tokens | Data check |
|---|---|---|---|---|---|
| "An inventory system with Products, Categories, and Suppliers…" | categories (4 fields), suppliers (6), products (9: `status` enum active/backordered/discontinued, `categoryId`, `supplierId`, optional `discontinuedAt`) | 3 × 18 | design 9 s + data 50 s | 2,124 in / 5,572 out | passed first time, 0 issues |
| `samples/library.schema.json` (parsed locally) | authors, books, loans | 3 × 20 | 61 s | 1,885 in / 7,215 out | passed first time, 0 issues |
| UI preset "Vet clinic" | pets, vets, appointments | 3 × 18 | 43.8 s total | 7,508 | passed |

What the generated data looked like:
- Products like *"20V MAX Cordless Drill/Driver Kit, 1/2 in."* (SKU `PT-DRL-20V-0412`, $149.99).
- Suppliers such as *Müller Werkzeug GmbH* (contact Jürgen Müller, Stuttgart address, `juergen.mueller@example.de`), *深圳华光照明有限公司* and *Taller Hernández Maquinaria Industrial S.A. de C.V.*
- **Edge cases were present and consistent:** 5 products with stock 0; prices from 0.99 to 9999; a 100-character product name; 3 null descriptions and 3 null websites (optional fields only). Every discontinued product had a `discontinuedAt` date, and every overdue loan had `returnedAt: null`.
- **Relationships are coherent:** `GET /api/loans?status=overdue&_expand=book` returned 4 loans, each with its book embedded. `GET /api/authors/1/books` returned that author's 2 books.

The repair turn wasn't needed in these runs: the generated schema plus the prompt rules gave clean data first time. The repair path is in `lib/generate.js`, and the demo generator's results go through the same checks.

**Endpoint and guard checks** (curl against the running server):
- **Lists and filters:** a list returned 200 with `X-Total-Count: 18`. `_page=2&_limit=5` gave ids 6–10. `_sort=price&_order=desc` worked, and so did `q=desk`.
- **Errors:** an unknown filter returned 400 listing the valid fields. An unknown resource returned 404 listing the available ones. Id 9999 returned 404.
- **Writes:** a POST with 7 problems returned 422 with all 7 field details: unknown field, missing fields, `"price":"cheap"`, a bad enum value, `categoryId: 999`. A valid POST returned 201 with `Location: /api/products/19`. `text/plain` was rejected with 415.
- **Delete with dependents:** deleting a supplier with 4 products returned 409 listing them. `?cascade=true` deleted it and its 4 products.
- **Chaos at 100% delay / 50% errors:** six requests took 0.57–0.69 s each, and 2 of them returned 429. With `?_chaos=off` the response came back in 6 ms. The request log showed `delay 576ms`.
- **CORS and guards:** a preflight from `http://localhost:3000` returned 204, and `localhost:5173` got `Access-Control-Allow-Origin`. An `https://evil.example` origin got 403. The control API from another localhost port got 403. A `Host: evil.example` header (DNS rebinding) got 403.
- **Control API errors:** a bad API key gave "The API key was rejected. Check it and try again." Records out of range returned 400, and so did broken JSON (with the parse position).

**UI checks** (built-in browser):
- Generate → step progress → schema cards, endpoints and a live data table.
- The playground's Create returned 201, and the new row flashed in the table. "Invalid create" returned 422. Row ✕ sends a DELETE.
- Chaos toggle on: requests showed `X-Mock-Chaos: delay 1816ms`, and one returned 500, all in the live log.
- Restarting the server restored the last API from `data/seed.json`.

**Bug found while testing:** posting shorthand `fields: {a: "string"}` to `/__/api/generate` crashed with a 500 (`rawFields is not iterable`). Fixed: generate input now goes through the same parser as design, and a non-list `fields` value gets a 400. A model that has already been normalised round-trips unchanged (checked on 4 models).

## Bug review (second pass)

I probed the edge cases with a 65-check script against the modules and a 37-check HTTP script against a keyless server. All of these failed before the fixes and pass now:

| Area | Bug | Fix |
|---|---|---|
| Data check | Uniqueness was required for `instructorName`, `ownerEmail`, `lastName`, `currencyCode`, `jobTitle`. In a real run this triggered a pointless repair turn: 86 s and 19.5k tokens, with *less* realistic data. | Only fields that identify the record itself must be unique. A role or category prefix may repeat. The same school prompt then took 44 s with no repair. |
| Data check | "None", "N/A", "TBD", "Bar" and "Default" were flagged as placeholders, though they are realistic for allergies, notes, rooms and venues. | Removed from the placeholder list. "test123", lorem ipsum and "Order Item 3" are still caught (the multi-word case was missed before). |
| Data check | 2 currencies across 10 records were flagged as "low variety". | Flags only identical values, or long text that barely varies. |
| Names | `singular("courses")` gave "cours" (also nurses, horses, expenses, licenses), so the UI and OpenAPI said "Create a cours". | Only -sses/-xes/-ches/-shes/-zes drop "es". |
| Parsing | Shorthand `enum:USD\|EUR` was lowercased. A `null` resource or field entry crashed with a 500. Field names starting with `_` clashed with `_sort`/`_page`. | Casing kept; clear 400s; leading `_` rejected. |
| API | `/api/products/0x1`, `1.0`, `01` and `1e0` all returned record 1. | Ids must be plain positive integers. |
| API | `?price=null` returned 400. A field named like `price_like` couldn't be filtered exactly. | `null` works for every type; an exact field name wins over an operator suffix. |
| API | Sorting put "Banana" before "apple". | Locale-aware, case-insensitive, numeric-aware; nulls last. |
| API | `_expand` overwrote a real field: a text `category` field, or a ref named `category` (losing its id). | Puts the parent under a free key (`category`, else `categoryRecord`). |
| API | `/api/users/1/messages` only matched the first ref (`senderId`), not `recipientId`. | Matches every reference to the parent. |
| API | `PUT` behaved like PATCH. | Full replacement with full validation. |
| Server | Chaos `{"enabled": "false"}` turned Chaos *on*. A failed `data/seed.json` write turned a successful generate into a 500. | Strict boolean; the save failure is logged, and the API still works. |
| Claude call | Max 32k output tokens could cut off the largest allowed datasets (1,500 values with long text). | 64k for the data call (streaming). |
| UI | The "Live at" time left out the design step. Background refreshes jumped the data table back to the top. Create on an emptied resource sent nulls and got a 422. | Total time shown; scroll position kept; valid default values per field type. |

**Re-tested after the fixes:**
- Demo data passes the check at 5, 18 and 30 records for all templates.
- Real AI school run (students, courses, enrollments, 3×18): 44 s, 2,339 in / 5,142 out tokens, passed first time. Dropped enrollments had `finalGrade: null`, and `?status=dropped&_expand=student&_expand=course` embedded both parents.
- An earlier real run of the same prompt exercised the repair turn: the badge showed "1 fixed by Claude", confirming that path works end to end.

## Files

| File | Purpose |
|---|---|
| `server.js` | HTTP server: mock routes, Chaos Mode, request log, control API, guards, seed persistence |
| `lib/schema.js` | Parse JSON / JSON Schema / shorthand, normalise the model, build the structured-output schema and the OpenAPI doc |
| `lib/generate.js` | The two Claude calls (design, data) plus the repair turn; demo-mode equivalents |
| `lib/quality.js` | Data checks shared by AI and demo mode; value validation shared with the store |
| `lib/store.js` | In-memory store: list/filter/sort/page/expand, validated create/update, delete with 409/cascade |
| `lib/demo.js` | Demo templates (inventory, clinic, blog, projects) and a seeded, field-aware fake-data generator |
| `public/index.html` | The single-page UI |
| `samples/` | Example JSON inputs |
| `PROMPTS.md` | The prompts and why they are shaped that way |
