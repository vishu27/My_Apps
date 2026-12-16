# Plain-English CSV & Data Explorer (Challenge 02)

Upload a small CSV (sales records, support tickets, survey data) and ask questions in plain English, such as
*"Which category had the highest average cost?"* or *"Show all rows with status Pending"*. Claude turns the
question into a **read-only SQLite query**. The app runs the query locally and shows the matching rows, a short
plain-English **takeaway** and, where it helps, a **bar or line chart**.

Built with Node.js (built-in `node:sqlite`, no native add-ons) and the official Anthropic SDK (`@anthropic-ai/sdk`).
Uses model `claude-opus-5-5`.

## Run

Requires Node.js 24 or later.

1. Get an Anthropic API key from https://platform.claude.com, then in PowerShell:
   ```powershell
   $env:ANTHROPIC_API_KEY = "sk-ant-..."
   ```
   (Or skip this and paste the key into the app's "API key" box.)
2. Install and start:
   ```powershell
   npm install
   npm start
   ```
   If PowerShell blocks `npm`, use `npm.cmd install` and `npm.cmd start`, or double-click `start.cmd`.
3. Open http://localhost:8788 (set `PORT` to use a different port). It runs alongside the Challenge 01 app on 8787.

Node may print `ExperimentalWarning: SQLite is an experimental feature` at startup. That's expected for the
built-in `node:sqlite` module and is harmless.

Without a key the app runs in a labelled **demo mode** that uses keyword rules instead of AI, so the UI can still be shown.

## How it works

```
CSV text ─► parse + clean + type columns ─► SQLite file ─► reopened READ-ONLY
                                                 │
question + column profile + 5 sample rows ─► Claude ─► JSON {sql, approach, chart}
                                                 │
                          SQL guard ─► run on read-only DB ─► error? feed it back to Claude once
                                                 │
                         result rows ─► Claude (low effort) ─► 1–2 sentence takeaway
```

- **Context injection.** Every question is sent with the table's real column names, detected types, empty-cell
  counts, min/max/average for numbers, date ranges, the most common values of text columns, and 5 sample rows.
  That's how the model knows that `status` holds `"Pending"`, or that `revenue` is already a clean number.
- **Structured output.** The SQL step returns a JSON schema enforced by the API, with fields `answerable`,
  `approach`, `sql`, `chart {type, x, y, title}` and `clarification`. Questions the data can't answer get an
  explanation instead of a made-up query.
- **Self-correction.** If SQLite rejects the query, the error is sent back to Claude with its own query, and it
  gets one more try.
- **Follow-ups.** The last 3 questions and their SQL are sent along, so "now only the North region" works.

## Safety: read-only by design

Three independent layers:
1. The CSV is loaded by a private connection, which is then closed. Queries run on a separate connection opened
   with `readOnly: true`, so SQLite itself refuses any write.
2. A guard accepts only a single `SELECT` / `WITH … SELECT` statement. It blocks `;`-chained statements and
   `INSERT/UPDATE/DELETE/DROP/ALTER/CREATE/ATTACH/PRAGMA/REPLACE INTO` and similar keywords, after stripping string
   literals and comments so that a value such as `'; drop'` is not mistaken for code.
3. Results are capped: 200 rows are shown and at most 100,000 are scanned for the count.

## Data clean-up (the messy-CSV edge cases)

Every fix is listed in the UI under "automatic clean-ups applied".

| Problem in the file | What the app does |
|---|---|
| `$1,250.00`, `USD 410.00`, `12%`, `(300)` | Parsed as numbers (currency symbols, codes, thousands separators and % removed; parentheses read as negative) |
| Empty cells, `N/A`, `-`, `null` | Stored as `NULL`, which averages and totals skip |
| Mixed date formats in one column (`2024-01-05`, `22/05/2024`, `Jun 20, 2024`) | Converted to `YYYY-MM-DD`. Day-first or month-first is decided from the values (a day > 12). Ambiguous columns are reported |
| `" pending "` vs `"Pending"` | Spaces trimmed. Values that differ only in capitalisation are flagged, and the prompt tells Claude to match case-insensitively |
| Codes with leading zeros (`00123`) | Kept as text so the zeros aren't lost |
| Long numeric IDs (16+ digits, such as order, card or phone numbers) | Kept as text, because a number can't store them exactly |
| Excel's default "CSV" export (Windows-1252, not UTF-8) | Detected and decoded so `£`, `€` and `é` survive |
| Very long text cells | Clipped in the prompt and the table (the full value shows on hover) |
| Result text starting with `=`, `+`, `-`, `@` | Prefixed with `'` in downloaded CSVs so Excel won't run it as a formula |
| Ragged rows, blank or duplicate headers, BOM, `;` or tab separators | Padded or trimmed, given unique snake_case names, BOM stripped, separator auto-detected |
| Empty file, header only, over 5 MB, 100k rows or 100 columns | Clear error message |

## Tested with the real API

Run on 2026-12-16 against `claude-opus-5-5`, using [`samples/sales.csv`](samples/sales.csv) (48 messy orders).
The four questions cost about $0.08 in total.

| Question | Result |
|---|---|
| *Which category had the highest average unit cost?* | `SELECT "category", ROUND(AVG("unit_cost"), 2) AS avg_unit_cost, COUNT(*) AS order_count FROM data GROUP BY "category" ORDER BY avg_unit_cost DESC`, shown as a **bar chart**. *"Furniture had the highest average unit cost at about $206.97 across 10 orders, well ahead of Software at $130.33. Office Supplies was the cheapest by far at $7.53, even though it had the most orders (17)."* (6.2 s) |
| *Show all rows with status Pending* | `… WHERE LOWER("status") = LOWER('Pending') ORDER BY "order_date" DESC` returns 13 rows, including the lowercase `" pending "` row from the messy file. The takeaway also pointed out that one pending order had no revenue recorded. (5.0 s) |
| *now only the ones in the North region* (follow-up) | The previous filter was kept and `AND LOWER("region") = LOWER('North')` added, giving 3 rows: *"…worth $5,860 in revenue combined…"* (4.4 s) |
| *What is the profit margin per product?* | Correctly **declined**: the file has no separate cost figure (revenue is just units × unit cost), so it offered revenue, units or average unit cost instead. |

## Files

| File | Purpose |
|---|---|
| `server.js` | HTTP server, prompts, Claude calls, self-correction loop, demo mode, question suggestions |
| `lib/csv.js` | CSV parser, cleaning and type inference |
| `lib/dataset.js` | SQLite loading, read-only connection, column profiling, SQL guard, query runner |
| `public/index.html` | UI: upload and preview, cleaning report, question bar, answers with chart, SQL and results |
| `samples/` | `sales.csv` (deliberately messy) and `support_tickets.csv` |
| `PROMPTS.md` | Key prompts and prompt-design notes |
