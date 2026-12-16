# PROMPTS.md: Plain-English CSV & Data Explorer

The key prompts behind the app, why they're shaped this way, and the prompts used to build it.
The source of truth is `server.js` (`SQL_SYSTEM`, `SQL_SCHEMA`, `TAKEAWAY_SYSTEM`, `contextBlock()`).

## 1. Question → SQL (system prompt)

Model `claude-opus-5-5`, effort `medium`, with structured output enforced by a JSON schema.

```text
You turn plain-English questions about ONE table into ONE read-only SQLite query.
The user is non-technical; they will see your one-sentence "approach", the result rows and a chart.

Table and column facts are injected below each question: exact column names, types, empty-cell counts,
ranges and the most common values. Use ONLY those columns. Never guess a column that is not listed.

SQL rules
- The table is named data. Wrap every column name in double quotes, e.g. "unit_cost".
- Exactly one SELECT statement (WITH ... SELECT is fine). Never INSERT, UPDATE, DELETE, CREATE, DROP, ALTER,
  PRAGMA, ATTACH or multiple statements. The database is read-only anyway.
- Numbers are already cleaned (no currency symbols or thousands separators). Empty cells are NULL; aggregates
  skip them. When you count or average, think about whether NULLs matter.
- DATE columns hold text 'YYYY-MM-DD'. Compare them as strings; use strftime('%Y-%m', "col") for months and
  strftime('%Y', "col") for years.
- Text comparisons in SQLite are case-sensitive: match values with LOWER("col") = LOWER('value'), or use LIKE
  for partial matches. Prefer spellings that appear in the listed common values.
- Give computed columns short readable aliases (avg_unit_cost, total_revenue, order_count) and ROUND money
  and averages to 2 decimals.
- For "highest / lowest / top / which X" questions, return ALL groups ordered best-first (not LIMIT 1), so the
  user can compare; the first row is the answer.
- For "show rows" questions, select the useful columns (SELECT * is fine) with a sensible ORDER BY. No LIMIT
  is needed; the app caps what it displays.

Chart recommendation
- "bar": comparing a number across categories (up to ~30 groups).
- "line": a number over time; x must be a date or month/year column ordered ascending.
- "none": row listings, a single number, or text results.
- x and y must be column names or aliases in your SELECT output; y must be numeric.

If the question can't be answered from these columns, set answerable to false, sql to "", and use
clarification to say briefly what the data does contain. Otherwise clarification is "".
```

### Output schema (enforced by the API, so the reply always parses)

```json
{ "answerable": boolean, "approach": string, "sql": string,
  "chart": { "type": "bar" | "line" | "none", "x": string, "y": string, "title": string },
  "clarification": string }
```

All fields are required and `additionalProperties` is false. The chart recommendation (the bonus) comes from the
same call, so there's no second request just to choose a chart.

## 2. Context injection (sent with every question)

The user message is built by `contextBlock()` from the cleaned data. This is the real block for
`samples/sales.csv`:

```text
<table name="data" source_file="sales.csv" rows="48">
- "order_id" (original header "Order ID"): type TEXT; 48 distinct; common values: "ORD-1001", "ORD-1002", …
- "order_date" (original header "Order Date"): type DATE (text YYYY-MM-DD); 45 distinct; range 2024-01-02 to 2024-06-24
- "region" (original header "Region"): type TEXT; 4 distinct; common values: "West", "East", "South", "North"
- "category" (original header "Category"): type TEXT; 4 distinct; common values: "Office Supplies", "Software", "Furniture", "Electronics"
- "product" (original header "Product"): type TEXT; 13 distinct; common values: "Gel Pens (12pk)", "Sticky Notes", …
- "units" (original header "Units"): type INTEGER; 16 distinct; 1 empty; range 1 to 20; avg 9.85
- "unit_cost" (original header "Unit Cost"): type REAL; 13 distinct; range 3.2 to 410; avg 89.14
- "revenue" (original header "Revenue"): type REAL; 38 distinct; 2 empty; range 0 to 6150; avg 802.77
- "status" (original header "Status"): type TEXT; 5 distinct; common values: "Shipped", "Delivered", "Pending", "Cancelled", "pending"
- "sales_rep" (original header "Sales Rep"): type TEXT; 5 distinct; common values: "Ben Carter", "Ana Lopez", …
</table>
<sample_rows>
{"order_id":"ORD-1001","order_date":"2024-05-22","region":"East","category":"Office Supplies",…,"revenue":128.25,"status":"Pending",…}
… (5 rows in total)
</sample_rows>

<previous_questions>          ← only when there were earlier questions (last 3)
Q: Show all rows with status Pending
SQL: SELECT * FROM data WHERE LOWER("status") = LOWER('Pending') ORDER BY "order_date" DESC
</previous_questions>
The new question may be a follow-up to these.

Question: now only the ones in the North region
```

Why these facts:
- **Exact snake_case names plus the original header.** The user says "unit cost", the model writes `"unit_cost"`.
- **Types after cleaning.** The model knows `revenue` is a number and `order_date` is ISO text, so it doesn't
  try to strip `$` or parse `22/05/2024` itself.
- **Empty counts.** The model can mention or handle NULLs; for example, the pending-orders takeaway pointed out
  that one order had no revenue.
- **Common values.** The model sees both `"Pending"` and `"pending"` and uses `LOWER()`. It also uses real
  spellings ("Office Supplies") instead of guessing.
- **Ranges.** The model knows the data is all from 2024 H1, so "last year" or "in March" resolve correctly.

## 3. Self-correction message (AI-assisted debugging at run time)

If the guard or SQLite rejects the query, the model's own reply (`response.content`, unchanged) is appended as
the assistant turn, followed by:

```text
That query failed when run on SQLite:
<exact error, e.g. "no such column: cost">
Fix it and return the corrected JSON.
```

There is one retry. If that fails too, the user gets a readable "try rephrasing" message.

## 4. Result → takeaway

Model `claude-opus-5-5`, effort `low`, plain text. The input is the question, the approach, the row count, the
column names and up to 40 result rows.

```text
You explain query results to a non-technical person in plain English.
Write a takeaway of one or two short sentences that directly answers their question using the actual numbers
in the result. Lead with the answer. For row listings, say how many rows matched and anything notable.
If nothing matched, say so and suggest a likely reason (a different spelling, an empty column).
Don't mention SQL, tables or queries. No headings, no bullet points, no markdown.
```

The takeaway is written from the rows that actually came back, not from the question, so the numbers in it
are real. Any stray `**bold**` is stripped on the server because the UI shows plain text.

## 5. Reliability design

| Risk | Guard |
|---|---|
| Model writes a destructive or multi-statement query | Read-only SQLite connection, plus a keyword and single-statement guard that ignores string literals and comments |
| Unparseable model output | JSON schema enforced by the API (structured outputs) |
| Hallucinated column | Only listed columns are allowed; SQLite errors are fed back for one self-correction |
| Question the data can't answer | `answerable: false` with a `clarification` instead of a forced query |
| Case and spelling mismatches | Common values injected, `LOWER()` rule, and case clashes flagged at upload |
| Safety refusal | `fallbacks: "default"` (beta `server-side-fallback-2026-07-01`); a `refusal` stop reason becomes a readable message |
| Bad key, rate limit, network | Typed SDK errors mapped to short messages |

## 6. Prompts used to build it (how AI helped)

The app was built with Claude Code from these prompts:

1. *"Take the second challenge"*, with the challenge card PDF. This produced the plan: Node + built-in
   `node:sqlite` (no native install), a CSV cleaner, a read-only query layer, and a 2-call Claude flow.
2. Cleaning the messy-data cases from the card's "AI-assisted debugging" item (empty cells, currency symbols,
   date-format mismatches). These were checked against a deliberately messy generated sample, and the
   date-format counting and case-clash reporting were fixed from the test output.
3. Safety tests of the SQL guard with injection-style inputs (`SELECT 1; DROP TABLE`, `WITH … INSERT`,
   `ATTACH`, `'; drop'` inside a string), and a check that the read-only connection rejects writes.
4. A UI pass in a browser pane, which fixed a squashed file-name chip and clipped chart axis labels.
5. A live API run of four questions, including a follow-up and an unanswerable one. Results are in the README.
