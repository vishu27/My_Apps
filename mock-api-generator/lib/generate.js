// Claude calls: (1) design a data model from plain English, (2) generate the records with a schema built
// from that model, checked in code and repaired once. Plus a labelled demo mode (no API key).

import Anthropic from "@anthropic-ai/sdk";
import { UserError, TYPES, normalizeModel, datasetSchema, singular } from "./schema.js";
import { checkDataset } from "./quality.js";
import { demoModel, demoData } from "./demo.js";

export const MODEL = "claude-opus-5-5";
const DATA_MAX_TOKENS = 64000; // up to 1,500 values with long text fits; streaming keeps long requests safe

// ---------------------------------------------------------------- shared call
function mapApiError(err) {
  if (err instanceof Anthropic.AuthenticationError) return new UserError(401, "The API key was rejected. Check it and try again.");
  if (err instanceof Anthropic.PermissionDeniedError) return new UserError(403, "This API key doesn't have access to the model.");
  if (err instanceof Anthropic.RateLimitError) return new UserError(429, "Rate limited by the Claude API - wait a moment and retry.");
  if (err instanceof Anthropic.BadRequestError) return new UserError(400, `Claude API rejected the request: ${err.message}`);
  if (err instanceof Anthropic.APIConnectionError) return new UserError(502, "Couldn't reach the Claude API. Check your internet connection.");
  if (err instanceof Anthropic.APIError) return new UserError(502, `Claude API error ${err.status}: ${err.message}`);
  return err;
}

async function callJson(client, usage, { system, schema, messages, effort = "medium", max_tokens = 32000 }) {
  let response;
  try {
    response = await client.beta.messages.stream({
      model: MODEL, max_tokens,
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default", // if a safety check declines, the API reruns on a fallback model
      system, messages,
      output_config: { effort, format: { type: "json_schema", schema } },
    }).finalMessage();
  } catch (err) { throw mapApiError(err); }
  usage.input_tokens += response.usage?.input_tokens || 0;
  usage.output_tokens += response.usage?.output_tokens || 0;
  if (response.stop_reason === "refusal") throw new UserError(422, "The model declined this request.");
  if (response.stop_reason === "max_tokens") throw new UserError(422, "The response was cut off: try fewer fields or fewer records.");
  const text = response.content.filter((b) => b.type === "text").map((b) => b.text).join("");
  try { return { data: JSON.parse(text), content: response.content }; }
  catch { throw new UserError(502, "The model returned invalid JSON. Please retry."); }
}

// ---------------------------------------------------------------- 1. design the data model
export const DESIGN_SYSTEM = `You are a senior backend engineer designing the data model for a mock REST API that frontend and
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
- ref is "" and enum_values is [] when they don't apply. Keep descriptions to a few words.`;

const DESIGN_SCHEMA = {
  type: "object", additionalProperties: false, required: ["resources", "notes"],
  properties: {
    resources: { type: "array", items: {
      type: "object", additionalProperties: false, required: ["name", "description", "fields"],
      properties: {
        name: { type: "string" }, description: { type: "string" },
        fields: { type: "array", items: {
          type: "object", additionalProperties: false, required: ["name", "type", "required", "description", "enum_values", "ref"],
          properties: {
            name: { type: "string" }, type: { type: "string", enum: TYPES }, required: { type: "boolean" },
            description: { type: "string" }, enum_values: { type: "array", items: { type: "string" } }, ref: { type: "string" },
          },
        } },
      },
    } },
    notes: { type: "string" },
  },
};

export async function designWithClaude(description, { apiKey }) {
  const client = new Anthropic({ apiKey });
  const usage = { input_tokens: 0, output_tokens: 0 };
  const { data } = await callJson(client, usage, {
    system: DESIGN_SYSTEM, schema: DESIGN_SCHEMA, effort: "low", max_tokens: 8000,
    messages: [{ role: "user", content: `<description>\n${description}\n</description>\n\nDesign the data model.` }],
  });
  const raw = data.resources.map((r) => ({ name: r.name, description: r.description, fields: r.fields.map((f) => ({ ...f, values: f.enum_values, ref: f.ref || undefined })) }));
  const model = normalizeModel(raw, { strict: false }); // fixable slips become warnings, not errors
  return { ...model, notes: data.notes, usage, mode: "ai" };
}

export function designDemo(description) {
  return { ...normalizeModel(demoModel(description).resources, { strict: false }), notes: "Demo mode: matched to a built-in template or guessed from the nouns you used.", mode: "demo" };
}

// ---------------------------------------------------------------- 2. generate records
export const DATA_SYSTEM = `You generate seed data for a mock REST API used by frontend developers and QA testers.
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
  a couple get none.`;

const EDGE_CASES = `Edge cases for QA (about 2-3 records per resource, mixed in, still realistic):
- a very long name or title (80-120 characters), names with accents or non-Latin script (Zoë, Müller, 李娜, O'Brien),
- boundary numbers (0 stock, a price of 0.99 or 9,999.00, a rating of exactly 5),
- optional fields set to null, an enum's rarest value, a date far in the past or in the near future,
- text with punctuation, emoji or a line break.`;

function dataPrompt({ resources, count, edgeCases, description }) {
  const lines = [];
  if (description) lines.push(`<domain_description>\n${description}\n</domain_description>`, "");
  lines.push(`Generate exactly ${count} records for each resource.`, "", "<resources>");
  for (const r of resources) {
    lines.push(`${r.name}${r.description ? ` (${r.description})` : ""}: ids 1-${count}`);
    for (const f of r.fields) {
      const t = f.type === "enum" ? `one of ${f.values.join(" | ")}` : f.type === "ref" ? `id of a ${singular(f.ref)} (1-${count})` : f.type;
      lines.push(`  - ${f.name}: ${t}${f.required ? "" : ", optional (null allowed)"}${f.description ? ` - ${f.description}` : ""}`);
    }
  }
  lines.push("</resources>", "", edgeCases ? EDGE_CASES : "No deliberate edge cases: typical, everyday records only.");
  return lines.join("\n");
}

export async function generateWithClaude({ resources, count, edgeCases, description }, { apiKey }) {
  const client = new Anthropic({ apiKey });
  const usage = { input_tokens: 0, output_tokens: 0 };
  const schema = datasetSchema(resources); // built from the model: enums, formats and nullability are enforced
  const messages = [{ role: "user", content: dataPrompt({ resources, count, edgeCases, description }) }];
  const first = await callJson(client, usage, { system: DATA_SYSTEM, schema, messages, max_tokens: DATA_MAX_TOKENS });
  let data = first.data;
  let check = checkDataset(resources, data, count);
  const firstIssues = check.issues;
  let repaired = false;

  if (check.issues.length) {
    // One repair turn in the same conversation (history unchanged): the exact problems, by record.
    messages.push({ role: "assistant", content: first.content });
    messages.push({ role: "user", content: `A data check found these problems:\n${check.issues.slice(0, 30).map((i) => `- ${i.message}`).join("\n")}${check.issues.length > 30 ? `\n- ...and ${check.issues.length - 30} more like these` : ""}

Return the complete dataset again with these fixed. Keep every record that had no problem exactly as it was.` });
    try {
      const second = await callJson(client, usage, { system: DATA_SYSTEM, schema, messages, max_tokens: DATA_MAX_TOKENS });
      const check2 = checkDataset(resources, second.data, count);
      if (check2.issues.length <= check.issues.length) { data = second.data; check = { ...check2, fixes: sumFixes(check.fixes, check2.fixes) }; repaired = true; }
    } catch (err) {
      if (err instanceof UserError && err.status === 401) throw err;
      // keep the first dataset: it's valid JSON for the schema, just with the listed issues
    }
  }
  return { data, quality: { first: firstIssues, final: check.issues, repaired, fixes: check.fixes, stats: check.stats }, usage, mode: "ai", model: MODEL };
}

const sumFixes = (a, b) => Object.fromEntries(Object.keys(a).map((k) => [k, a[k] + b[k]]));

export function generateDemo({ resources, count, edgeCases }) {
  const data = demoData(resources, count, edgeCases);
  const check = checkDataset(resources, data, count);
  return { data, quality: { first: check.issues, final: check.issues, repaired: false, fixes: check.fixes, stats: check.stats }, mode: "demo", model: "heuristic-demo" };
}

