// Demo mode (no API key): built-in data-model templates and a field-name-aware fake data generator.
// Deterministic (seeded), so the same model always gives the same data.
import { shouldBeUnique } from "./quality.js";

const TEMPLATES = [
  { match: /invent|product|supplier|warehouse|stock|catalog|shop|store/i, resources: [
    { name: "categories", description: "Product categories", fields: { name: "string", slug: "string", description: "text" } },
    { name: "suppliers", description: "Companies we buy from", fields: { companyName: "string", contactEmail: "email", phone: "string", country: "string", website: "url", rating: "number" } },
    { name: "products", description: "Items for sale", fields: { name: "string", sku: "string", price: "number", stock: "integer", status: "enum:active|backordered|discontinued", categoryId: "ref:categories", supplierId: "ref:suppliers", discontinuedAt: "date?" } },
  ] },
  { match: /clinic|patient|doctor|hospital|appointment|medical|health/i, resources: [
    { name: "doctors", description: "Clinicians", fields: { fullName: "string", specialty: "enum:general_practice|cardiology|dermatology|pediatrics|orthopedics", email: "email", phone: "string", acceptingPatients: "boolean" } },
    { name: "patients", description: "Registered patients", fields: { firstName: "string", lastName: "string", dateOfBirth: "date", email: "email", phone: "string", city: "string", allergies: "text?" } },
    { name: "appointments", description: "Booked visits", fields: { patientId: "ref:patients", doctorId: "ref:doctors", scheduledAt: "datetime", durationMinutes: "integer", status: "enum:scheduled|completed|cancelled|no_show", reason: "string", notes: "text?" } },
  ] },
  { match: /blog|post|article|comment|author|cms|news/i, resources: [
    { name: "authors", description: "Writers", fields: { fullName: "string", email: "email", bio: "text", website: "url?" } },
    { name: "posts", description: "Published articles", fields: { title: "string", slug: "string", body: "text", status: "enum:draft|published|archived", publishedAt: "datetime?", authorId: "ref:authors", readMinutes: "integer" } },
    { name: "comments", description: "Reader comments", fields: { postId: "ref:posts", authorName: "string", body: "text", createdAt: "datetime", approved: "boolean" } },
  ] },
  { match: /project|task|team|kanban|sprint|issue|ticket/i, resources: [
    { name: "members", description: "Team members", fields: { fullName: "string", email: "email", role: "enum:engineer|designer|product_manager|qa", startDate: "date" } },
    { name: "projects", description: "Projects", fields: { name: "string", description: "text", status: "enum:planning|active|on_hold|done", dueDate: "date", ownerId: "ref:members" } },
    { name: "tasks", description: "Work items", fields: { title: "string", projectId: "ref:projects", assigneeId: "ref:members?", priority: "enum:low|medium|high|urgent", status: "enum:todo|in_progress|in_review|done", estimateHours: "number", createdAt: "datetime" } },
  ] },
];

const fieldsToList = (fields) => Object.entries(fields).map(([name, t]) => {
  const optional = t.endsWith("?"); const s = optional ? t.slice(0, -1) : t;
  const [type, arg] = s.split(":");
  return { name, type, required: !optional, ...(type === "enum" ? { values: arg.split("|") } : {}), ...(type === "ref" ? { ref: arg } : {}) };
});

export function demoModel(description) {
  const t = TEMPLATES.find((x) => x.match.test(description));
  if (t) return { resources: t.resources.map((r) => ({ ...r, fields: fieldsToList(r.fields) })) };
  // Guess resources from capitalised or listed nouns: "A gym with Members, Trainers and Classes".
  const after = description.match(/\bwith\s+(.+)/i)?.[1] || description;
  let names = [...after.matchAll(/\b([A-Z][a-z]+(?:\s[A-Z][a-z]+)?)\b/g)].map((m) => m[1]).filter((w) => !/^(A|An|The|And|With|For|Of)$/.test(w));
  if (names.length < 2) names = after.split(/,|\band\b/).map((s) => s.trim().split(/\s+/).pop()).filter((w) => w && w.length > 2);
  names = [...new Set(names)].slice(0, 3);
  if (!names.length) names = ["Items", "Owners"];
  return { resources: names.map((n, i) => ({
    name: n, description: "",
    fields: [
      { name: "name", type: "string", required: true }, { name: "description", type: "text", required: false },
      { name: "status", type: "enum", values: ["active", "inactive", "archived"], required: true },
      { name: "createdAt", type: "datetime", required: true },
      ...(i > 0 ? [{ name: `${names[0].toLowerCase().replace(/s$/, "")}Id`, type: "ref", ref: names[0], required: true }] : []),
    ],
  })) };
}

// ---------------------------------------------------------------- word banks
const FIRST = ["Amara", "Liam", "Sofia", "Kenji", "Priya", "Mateo", "Chloé", "Oluwaseun", "Hannah", "Diego", "Mei", "Lukas", "Fatima", "Noah", "Ingrid", "Rahul", "Ava", "Tomás", "Yuki", "Grace", "Omar", "Elena", "Kwame", "Isabella", "Arjun", "Freya", "Hiroshi", "Nadia", "Samuel", "Leila"];
const LAST = ["Okafor", "Bennett", "García", "Tanaka", "Sharma", "Rossi", "Dubois", "Adeyemi", "Schmidt", "Hernández", "Chen", "Novak", "Haddad", "Walsh", "Lindqvist", "Patel", "Murphy", "Silva", "Kowalski", "Nguyen", "Fischer", "Mensah", "O'Connor", "Ivanova", "Park", "Costa", "Jensen", "Moreau", "Kaur", "Duarte"];
const COMPANY_A = ["Northwind", "Bluepeak", "Ironbark", "Silverline", "Harbor & Pine", "Cedarbrook", "Lumen", "Redwood", "Atlas", "Meridian", "Granite Bay", "Foxglove", "Brightwater", "Summit", "Oakhaven"];
const COMPANY_B = ["Trading Co.", "Supply", "Industries", "Wholesale", "Logistics", "Manufacturing", "Imports Ltd", "Goods", "Partners", "Distribution"];
const PRODUCT_ADJ = ["Walnut", "Ergonomic", "Compact", "Stainless", "Wireless", "Organic", "Insulated", "Foldable", "Ceramic", "Recycled", "Heavy-Duty", "Bamboo", "Matte Black", "Linen", "Solar"];
const PRODUCT_NOUN = ["Standing Desk", "Office Chair", "Water Bottle", "Desk Lamp", "Backpack", "Coffee Grinder", "Monitor Arm", "Throw Blanket", "Cutting Board", "Bluetooth Speaker", "Notebook Set", "Plant Pot", "Travel Mug", "Keyboard", "Yoga Mat"];
const CATEGORY = ["Home Office", "Kitchen & Dining", "Outdoor Gear", "Electronics", "Stationery", "Wellness", "Garden", "Travel", "Lighting", "Furniture", "Audio", "Storage", "Textiles", "Fitness", "Gifts"];
const TITLES = ["Why We Rewrote Our Checkout in a Weekend", "A Practical Guide to Indoor Herb Gardens", "What Ten Years of Remote Work Taught Me", "The Quiet Cost of Meetings", "How to Choose Your First Road Bike", "Five Recipes for Busy Weeknights", "Inside a Small-Batch Coffee Roastery", "Budget Travel in Portugal: A Field Guide", "Designing Forms People Actually Finish", "Notes From a First Marathon", "The Case for Boring Technology", "Repairing Instead of Replacing", "A Beginner's Map of the Night Sky", "Lessons From Running a Bookshop", "Sourdough, Explained Simply"];
const CITIES = ["Lisbon", "Toronto", "Nairobi", "Osaka", "Melbourne", "Austin", "Kraków", "Bogotá", "Edinburgh", "Pune", "Rotterdam", "Accra", "Montréal", "Seoul", "Valencia"];
const COUNTRIES = ["Portugal", "Canada", "Kenya", "Japan", "Australia", "United States", "Poland", "Colombia", "United Kingdom", "India", "Netherlands", "Ghana", "Germany", "South Korea", "Spain"];
const SENTENCES = ["Built to last with reinforced seams and a five-year warranty.", "Customers mention it holds up well to daily use.", "Ships flat-packed; assembly takes about 20 minutes.", "Our most requested item this season.", "Pairs well with the matching accessories in this range.", "Sourced from a family-run workshop we've worked with since 2019.", "Easy to clean and dishwasher safe.", "Prefers mornings; follow-up calls before 11am work best.", "Asked to be contacted by email rather than phone.", "Renewal discussed at the last meeting; decision expected next quarter.", "Writes about urban gardening, cycling and slow travel.", "Former newspaper editor turned independent writer.", "Great read, the section on budgeting was exactly what I needed.", "I tried this last weekend and it worked perfectly.", "Could you share the source for the second chart?"];
const REASONS = ["Annual check-up", "Persistent cough", "Follow-up after blood test", "Knee pain when running", "Skin rash", "Vaccination", "Prescription renewal", "Back pain", "Headaches", "Sports injury assessment"];
const GENERIC_ADJ = ["Riverside", "Golden", "Northern", "Evergreen", "Harbor", "Maple", "Sunrise", "Copper", "Willow", "Stonegate", "Juniper", "Coastal", "Highland", "Amber", "Lakeside"];
const GENERIC_NOUN = ["Studio", "Collective", "Workshop", "Program", "Circle", "Series", "Club", "Lab", "House", "Project", "Initiative", "Network", "Guild", "Center", "Hub"];
const LONG = "Limited Edition Hand-Finished Reclaimed Oak and Brushed Brass Executive Standing Desk with Integrated Cable Tray";

// ---------------------------------------------------------------- generator
function rng(seed) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const hash = (s) => [...s].reduce((h, c) => (Math.imul(h, 31) + c.charCodeAt(0)) | 0, 7);
const slugify = (s) => s.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
const PEOPLE = /(patient|doctor|author|member|customer|employee|user|student|teacher|trainer|person|people|staff|contact|client|guest|owner|reviewer|instructor)/i;

export function demoData(resources, count, edgeCases) {
  const data = {};
  for (const r of resources) {
    const rand = rng(hash(r.name));
    const pick = (arr, i) => arr[(i * 7 + Math.floor(rand() * arr.length)) % arr.length];
    const people = PEOPLE.test(r.name);
    data[r.name] = Array.from({ length: count }, (_, i) => {
      const first = FIRST[(i * 7 + hash(r.name)) % FIRST.length], last = LAST[(i * 11 + 3) % LAST.length];
      const company = `${COMPANY_A[i % COMPANY_A.length]} ${COMPANY_B[(i * 3) % COMPANY_B.length]}`;
      const product = `${PRODUCT_ADJ[(i * 4) % PRODUCT_ADJ.length]} ${PRODUCT_NOUN[(i * 7 + 2) % PRODUCT_NOUN.length]}`;
      const edge = edgeCases && (i === 2 || i === count - 3);
      const row = {};
      let nameValue = "";
      for (const f of r.fields) {
        const n = f.name.toLowerCase();
        if (!f.required && (edge || rand() < 0.25)) { row[f.name] = null; continue; }
        let v;
        switch (f.type) {
          case "ref": v = 1 + Math.floor(rand() * count); break;
          case "enum": v = f.values[i < f.values.length ? i : Math.floor(rand() * f.values.length)]; break;
          case "boolean": v = rand() < 0.7; break;
          case "integer":
            v = /stock|quantity|qty|inventory/.test(n) ? (edge ? 0 : Math.floor(rand() * 400))
              : /minute|duration/.test(n) ? [15, 20, 30, 45, 60][i % 5]
              : /year/.test(n) ? 1990 + Math.floor(rand() * 35)
              : /age/.test(n) ? 18 + Math.floor(rand() * 60)
              : /read/.test(n) ? 3 + Math.floor(rand() * 15) : 1 + Math.floor(rand() * 120);
            break;
          case "number":
            v = /price|cost|amount|total|fee|salary/.test(n) ? (edge ? 9999 : Math.round((4 + rand() * 600) * 100) / 100 - 0.01)
              : /rating|score/.test(n) ? (edge ? 5 : Math.round((2.5 + rand() * 2.5) * 10) / 10)
              : /hour|estimate/.test(n) ? [0.5, 1, 2, 3, 5, 8, 13][i % 7]
              : Math.round(rand() * 100000) / 100;
            v = Math.round(v * 100) / 100;
            break;
          case "date": {
            const past = /birth|dob/.test(n) ? 365 * (20 + rand() * 55) : /due|end|expir/.test(n) ? -rand() * 120 : rand() * 700;
            v = new Date(Date.UTC(2026, 11, 16) - past * 864e5).toISOString().slice(0, 10);
            break;
          }
          case "datetime": {
            const future = /scheduled|start|due/.test(n) && rand() < 0.4;
            const t = Date.UTC(2026, 11, 16) + (future ? 1 : -1) * Math.floor(rand() * 600 * 864e5);
            v = new Date(t - (t % 9e5)).toISOString().replace(".000", "");
            break;
          }
          case "email": {
            const base = people || nameValue === "" ? `${first}.${last}` : nameValue;
            v = `${slugify(base).replace(/-/g, ".")}${people ? "" : ""}@example.${["com", "org", "net"][i % 3]}`;
            break;
          }
          case "url": v = `https://example.com/${r.name}/${slugify(nameValue || `${first}-${last}`) || i + 1}`; break;
          default: { // string / text
            if (n === "firstname") v = edge ? "Zoë-Mária" : first;
            else if (n === "lastname") v = edge ? "Nakamura-Müller" : last;
            else if (/fullname|^name$|authorname|contactname/.test(n) && (people || /author|contact/.test(n))) v = edge ? "Siobhán Nic Fhionnlaoich-Okonkwo" : `${first} ${last}`;
            else if (/company|supplier|vendor|brand/.test(n) || (/^name$/.test(n) && /supplier|vendor|compan|brand|partner/.test(r.name))) v = company;
            else if (/^name$|productname|title/.test(n) && /product|item|inventor/.test(r.name)) v = edge ? (i === 2 ? LONG : "Professional-Grade Twelve-Piece Japanese Damascus Steel Kitchen Knife Set with Magnetic Walnut Block") : product;
            else if (/^name$/.test(n) && /categor|tag|genre|department/.test(r.name)) v = CATEGORY[i % CATEGORY.length];
            else if (/title/.test(n)) v = edge ? `${TITLES[i % TITLES.length]}: A Longer Look at What Went Right, What Went Wrong, and What Comes Next` : TITLES[i % TITLES.length];
            else if (/slug/.test(n)) v = slugify(nameValue || TITLES[i % TITLES.length]);
            else if (/sku|code/.test(n)) v = `${(nameValue || product).split(/\s+/).map((w) => w[0]).join("").toUpperCase().slice(0, 3)}-${String(1000 + Math.floor(rand() * 9000))}`;
            else if (/phone|mobile/.test(n)) v = `+1 ${["415", "212", "617", "206", "312"][i % 5]}-555-0${String(100 + i * 13).slice(-3)}`;
            else if (/city/.test(n)) v = CITIES[(i * 2) % CITIES.length];
            else if (/country/.test(n)) v = COUNTRIES[(i * 3) % COUNTRIES.length];
            else if (/reason|subject/.test(n)) v = REASONS[i % REASONS.length];
            else if (/specialt/.test(n)) v = ["Cardiology", "Dermatology", "Pediatrics"][i % 3];
            else if (/allerg/.test(n)) v = ["Penicillin", "Peanuts", "Latex", "Pollen"][i % 4];
            else if (f.type === "text" || /desc|bio|body|content|note|comment|summary|message/.test(n)) v = edge ? `${pick(SENTENCES, i)} 👍\nSecond line: ${pick(SENTENCES, i + 3)}` : `${pick(SENTENCES, i)} ${pick(SENTENCES, i + 5)}`;
            else if (/^name$/.test(n)) v = `${GENERIC_ADJ[i % GENERIC_ADJ.length]} ${GENERIC_NOUN[(i * 3) % GENERIC_NOUN.length]}`;
            else v = `${GENERIC_ADJ[(i * 2) % GENERIC_ADJ.length]} ${GENERIC_NOUN[(i * 5) % GENERIC_NOUN.length]}`;
          }
        }
        if (!nameValue && typeof v === "string" && /name|title/i.test(f.name)) nameValue = v;
        row[f.name] = v;
      }
      return row;
    });
    dedupe(r, data[r.name]);
  }
  return data;
}

// Word banks are finite: make values that should be unique distinct in a realistic way
// (a middle initial, a product-line word, a numbered email or slug).
const QUALIFIERS = ["Essentials", "Pro", "Classic", "Select", "Plus", "Studio", "Prime", "Lite", "Max", "Original"];

function dedupe(r, rows) {
  for (const f of r.fields) {
    if (!(shouldBeUnique(f.name, r.singular) || /^(company|business|store|venue)_?name$/i.test(f.name)) || !["string", "email"].includes(f.type)) continue;
    const seen = new Map();
    rows.forEach((row, i) => {
      const v = row[f.name];
      if (typeof v !== "string") return;
      const key = v.toLowerCase();
      const n = seen.get(key) || 0;
      seen.set(key, n + 1);
      if (!n) return;
      let nv;
      if (f.type === "email") nv = v.replace("@", `${n + 1}@`);
      else if (/slug/i.test(f.name)) nv = `${v}-${n + 1}`;
      else if (/sku|code/i.test(f.name)) nv = v.replace(/\d+$/, (d) => String((Number(d) + 137 * (i + 1)) % 9000 + 1000));
      else if (/phone/i.test(f.name)) nv = v.replace(/\d{3}$/, String(200 + i * 7).slice(-3));
      else if (/^[A-Z][\p{L}'-]+ [A-Z][\p{L}'-]+$/u.test(v)) nv = v.replace(" ", ` ${"ABCDEFGHJKLMNPRSTW"[(i + n) % 18]}. `); // person: middle initial
      else nv = `${v} ${QUALIFIERS[(i + n) % QUALIFIERS.length]}`;
      row[f.name] = nv;
      seen.set(nv.toLowerCase(), 1);
    });
  }
}
