import express from "express";
import pg from "pg";
import { randomBytes } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";

const connStr = process.env.DATABASE_URL;
const isLocalDb = connStr ? connStr.includes("localhost") || connStr.includes("127.0.0.1") : false;
const ssl =
  process.env.DATABASE_SSL === "false"
    ? false
    : process.env.DATABASE_SSL === "true" || !isLocalDb
      ? { rejectUnauthorized: false }
      : false;

const db = connStr ? new pg.Pool({ connectionString: connStr, ssl }) : null;
let schemaReady = null;
function initDb() {
  if (!db) throw new Error("Missing DATABASE_URL environment variable.");
  if (!schemaReady) {
    schemaReady = (async () => {
      await db.query("create table if not exists workspaces(ws text primary key)");
      await db.query("create table if not exists invoices(id text primary key, ws text not null, data jsonb not null)");
      await db.query("insert into workspaces(ws) select distinct ws from invoices on conflict do nothing");
    })().catch((err) => {
      schemaReady = null;
      throw err;
    });
  }
  return schemaReady;
}

const id = (n) => randomBytes(n).toString("hex");
const today = () => new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
const addDays = (days) => {
  const [y, m, d] = today().split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return dt.toISOString().slice(0, 10);
};
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const money = (d) => esc(`${d.currency} ${Number(d.amount).toLocaleString("en-IN")}`);
const TONES = ["polite", "firm", "final"];
const BOT_UA = /WhatsApp|Slackbot|TelegramBot|facebookexternalhit|Twitterbot|Discordbot|LinkedInBot|Googlebot|Applebot|bingbot|Preview/i;

const shape = {
  client: z.string().trim().min(1).max(100),
  business: z.string().trim().min(1).max(100).describe("Who is owed the money"),
  number: z.string().trim().min(1).max(40),
  amount: z.number().positive(),
  currency: z.string().trim().toUpperCase().length(3).default("INR"),
  due: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  upi: z.string().trim().max(80).default("").describe("UPI ID, empty if not on the invoice. Never invent one."),
  polite: z.string().trim().max(1000),
  firm: z.string().trim().max(1000),
  final: z.string().trim().max(1000),
};
const Invoice = z.object(shape);

const activeWs = async (ws) =>
  Boolean(ws && (await db.query("select 1 from workspaces where ws=$1", [ws])).rowCount);
const all = async (ws) => (await db.query("select id, data from invoices where ws=$1 order by data->>'due'", [ws])).rows;
const one = async (i) => (await db.query("select * from invoices where id=$1", [i])).rows[0];
const patch = (i, p) => db.query("update invoices set data = data || $2 where id=$1", [i, p]);

async function add(ws, input, extra = {}) {
  const i = id(12);
  const parsed = Invoice.parse(input);
  await db.query("insert into invoices values($1,$2,$3)", [
    i,
    ws,
    { ...parsed, published: false, paid: false, views: 0, promise: "", ...extra },
  ]);
  return i;
}

const status = (d) => {
  const t = today();
  if (d.paid) return "Paid";
  if (!d.published) return "Draft";
  if (d.promise) return d.promise < t ? `Missed promise (${d.promise})` : `Promised ${d.promise}`;
  if (d.due < t) return "Overdue";
  if (d.views) return "Viewed";
  return "Sent";
};

const badgeClass = (st) => {
  if (st === "Paid") return "badge-green";
  if (st === "Overdue" || st.startsWith("Missed")) return "badge-red";
  if (st.startsWith("Promised")) return "badge-indigo";
  if (st === "Viewed") return "badge-amber";
  if (st === "Draft") return "badge-slate";
  return "badge-blue";
};

function summarize(rows) {
  const t = today();
  const sums = { outstanding: {}, overdue: {}, collected: {} };
  let promisedCount = 0;
  const put = (k, d) => { sums[k][d.currency] = (sums[k][d.currency] || 0) + Number(d.amount); };
  for (const { data: d } of rows) {
    if (d.paid) { put("collected", d); continue; }
    put("outstanding", d);
    if (d.published && (d.due < t || (d.promise && d.promise < t))) put("overdue", d);
    if (d.promise && d.promise >= t) promisedCount++;
  }
  const fmt = (o) => Object.entries(o).map(([c, n]) => esc(`${c} ${n.toLocaleString("en-IN")}`)).join(" + ") || "0";
  return { outstanding: fmt(sums.outstanding), overdue: fmt(sums.overdue), collected: fmt(sums.collected), promisedCount };
}

const page = (title, body) => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex">
<title>${esc(title)}</title>
<style>
:root{
  color-scheme:light dark;
  --bg:light-dark(#f4f6fb,#0b1120);
  --paper:light-dark(#ffffff,#131c31);
  --subtle:light-dark(#f8fafc,#1b2640);
  --ink:light-dark(#0f172a,#f1f5f9);
  --muted:light-dark(#475569,#94a3b8);
  --line:light-dark(#dce3f0,#293552);
  --blue:#2563eb;
  --blue-hover:#1d4ed8;
  --green-bg:light-dark(#dcfce7,#14532d);--green-fg:light-dark(#166534,#86efac);
  --red-bg:light-dark(#fee2e2,#7f1d1d);--red-fg:light-dark(#991b1b,#fca5a5);
  --amber-bg:light-dark(#fef3c7,#78350f);--amber-fg:light-dark(#92400e,#fcd34d);
  --indigo-bg:light-dark(#e0e7ff,#312e81);--indigo-fg:light-dark(#3730a3,#c7d2fe);
  --slate-bg:light-dark(#e2e8f0,#1e293b);--slate-fg:light-dark(#334155,#cbd5e1);
  --blue-bg:light-dark(#dbeafe,#1e3a8a);--blue-fg:light-dark(#1e40af,#93c5fd);
}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.55 system-ui,-apple-system,Segoe UI,Roboto,sans-serif}
main{max-width:760px;margin:0 auto;padding:24px 16px 48px}
header.top{display:flex;justify-content:space-between;align-items:center;gap:12px;margin-bottom:20px}
.brand{font-weight:800;font-size:1.15rem;letter-spacing:-0.02em;text-decoration:none;display:inline-flex;align-items:center;gap:8px}
.dot{width:10px;height:10px;border-radius:999px;background:var(--blue);display:inline-block}
section,.card{background:var(--paper);border:1px solid var(--line);border-radius:12px;padding:18px;margin:14px 0;box-shadow:0 1px 2px rgba(15,23,42,.04)}
.hero{border-top:4px solid var(--blue);padding:26px}
h1{margin:0 0 6px;font-size:1.65rem;letter-spacing:-0.02em}
h2{margin:0 0 10px;font-size:1.1rem}
p{margin:6px 0}
.muted{color:var(--muted);font-size:0.92rem}
.sum{font-size:2rem;font-weight:800;font-variant-numeric:tabular-nums;letter-spacing:-0.02em;margin:6px 0}
.kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(145px,1fr));gap:10px;margin:14px 0}
.kpi{background:var(--paper);border:1px solid var(--line);border-radius:10px;padding:12px 14px}
.kpi-label{font-size:0.78rem;text-transform:uppercase;letter-spacing:0.04em;color:var(--muted);font-weight:600}
.kpi-val{font-size:1.25rem;font-weight:750;font-variant-numeric:tabular-nums;margin-top:2px}
.row{display:flex;justify-content:space-between;align-items:flex-start;gap:12px;flex-wrap:wrap}
.badge{display:inline-block;padding:2px 9px;border-radius:999px;font-size:0.78rem;font-weight:600}
.badge-green{background:var(--green-bg);color:var(--green-fg)}
.badge-red{background:var(--red-bg);color:var(--red-fg)}
.badge-amber{background:var(--amber-bg);color:var(--amber-fg)}
.badge-indigo{background:var(--indigo-bg);color:var(--indigo-fg)}
.badge-slate{background:var(--slate-bg);color:var(--slate-fg)}
.badge-blue{background:var(--blue-bg);color:var(--blue-fg)}
.grid2{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:10px}
input,textarea{width:100%;padding:9px 11px;font:inherit;border:1px solid var(--line);border-radius:8px;background:var(--subtle);color:var(--ink);margin-top:4px}
label{display:block;margin:10px 0;font-size:0.88rem;font-weight:600;color:var(--muted)}
button,.btn{display:inline-flex;align-items:center;gap:6px;margin:8px 8px 0 0;padding:9px 15px;border:0;border-radius:8px;background:var(--blue);color:#fff;font:inherit;font-weight:600;cursor:pointer;text-decoration:none;font-size:0.92rem}
button:hover,.btn:hover{background:var(--blue-hover)}
.btn-ghost{background:transparent;color:var(--ink);border:1px solid var(--line)}
.btn-ghost:hover{background:var(--subtle)}
.btn-wa{background:#16a34a}.btn-wa:hover{background:#15803d}
.btn-sm{padding:6px 11px;font-size:0.84rem;margin:0}
.codebox{display:flex;align-items:center;justify-content:space-between;gap:10px;background:var(--subtle);border:1px solid var(--line);border-radius:8px;padding:9px 12px;margin:10px 0}
code{word-break:break-all;font-size:0.86rem}
a{color:inherit}
details summary{cursor:pointer;font-weight:600}
.steps{margin:10px 0 0;padding-left:20px;color:var(--muted);font-size:0.9rem}
.steps li{margin:4px 0}
.notice{background:var(--subtle);border-left:3px solid var(--blue);padding:10px 12px;border-radius:6px;margin:10px 0;font-size:0.9rem}
</style>
</head>
<body>
<main>${body}</main>
<script>
document.addEventListener("click", async (e) => {
  const btn = e.target.closest("[data-copy]");
  if (!btn) return;
  const val = btn.getAttribute("data-copy");
  try {
    await navigator.clipboard.writeText(val);
    const old = btn.textContent;
    btn.textContent = "Copied!";
    setTimeout(() => { btn.textContent = old; }, 1400);
  } catch {
    prompt("Copy this value:", val);
  }
});
</script>
</body>
</html>`;

const app = express();
app.set("trust proxy", 1);
app.use(express.json({ limit: "100kb" }), express.urlencoded({ extended: false }));
app.use((req, res, next) => {
  res.set({ "Cache-Control": "no-store", "Referrer-Policy": "same-origin" });
  next();
});

const base = (req) => `${req.protocol}://${req.get("host")}`;
const keyOf = (req) => /(?:^|; )ws=([a-f0-9]{32})/.exec(req.headers.cookie || "")?.[1];
const setKey = (req, res, k) =>
  res.cookie("ws", k, { httpOnly: true, sameSite: "lax", secure: req.secure, maxAge: 30 * 864e5 });
const wrap = (fn) => async (req, res, next) => {
  try {
    await initDb();
    await fn(req, res);
  } catch (err) {
    next(err);
  }
};
const gone = (res) =>
  res.status(404).send(page("Not found", `<section class="hero"><h1>Page not found</h1><p class="muted">Check the link, or ask the sender to publish this invoice.</p></section>`));

app.get("/health", (_req, res) => res.status(200).json({ ok: true }));

app.get("/", wrap(async (req, res) => {
  const rawWs = keyOf(req);
  const ws = (await activeWs(rawWs)) ? rawWs : null;
  if (rawWs && !ws) res.clearCookie("ws");
  if (!ws) {
    return res.send(page("ChaseFlow — Claude-Powered Invoice Chasing", `
<header class="top"><span class="brand"><span class="dot"></span>ChaseFlow</span><span class="badge badge-slate">Zero AI on server · MCP ready</span></header>
<section class="hero">
  <h1>Turn Claude into your accounts receivable assistant.</h1>
  <p class="muted">Tell Claude who owes you money. ChaseFlow stores the invoice, gives you editable WhatsApp follow-ups, hosts a live UPI payment &amp; promise-date link for your client, and reports back who opened or committed to pay.</p>
  <form method="post" action="/start"><button>Create my test workspace</button></form>
  <p class="muted" style="margin-top:12px">Includes 4 realistic sample invoices + your private Claude MCP connector URL. No signup required.</p>
</section>
<section>
  <h2>Why ChaseFlow exists (beyond Claude alone)</h2>
  <ol class="steps">
    <li><strong>Live client surface:</strong> Claude can't host a public payment link with a UPI link and a "commit payment date" form.</li>
    <li><strong>Real behavioral signals:</strong> Counts page views (skipping common preview bots) and payment promises.</li>
    <li><strong>Closed-loop chasing:</strong> Ask Claude next week who has 3 page views or missed a promise date.</li>
  </ol>
</section>`));
  }

  const rows = await all(ws);
  const s = summarize(rows);
  const mcpUrl = `${base(req)}/mcp/${ws}`;

  const cards = rows.map(({ id: invId, data: d }) => {
    const st = status(d);
    const clientUrl = `${base(req)}/i/${invId}`;
    return `<section>
  <div class="row">
    <div>
      <a href="/edit/${invId}" style="text-decoration:none"><strong>${esc(d.client)}</strong> <span class="muted">${esc(d.number)}</span></a>
      <div class="sum" style="font-size:1.55rem">${money(d)}</div>
    </div>
    <span class="badge ${badgeClass(st)}">${esc(st)}</span>
  </div>
  <div class="row" style="align-items:center;margin-top:6px">
    <span class="muted">Due ${esc(d.due)} · ${d.views} page ${d.views === 1 ? "view" : "views"}</span>
    <div>
      ${d.published ? `<a class="btn btn-ghost btn-sm" target="_blank" href="${clientUrl}">Client link</a>` : ""}
      <a class="btn btn-sm" href="/edit/${invId}">Review &amp; chase</a>
    </div>
  </div>
</section>`;
  }).join("");

  res.send(page("Your invoices — ChaseFlow", `
<header class="top">
  <a class="brand" href="/"><span class="dot"></span>ChaseFlow</a>
  <span class="badge badge-blue">Workspace active</span>
</header>
<div class="kpis">
  <div class="kpi"><div class="kpi-label">Outstanding</div><div class="kpi-val">${s.outstanding}</div></div>
  <div class="kpi"><div class="kpi-label">Overdue</div><div class="kpi-val">${s.overdue}</div></div>
  <div class="kpi"><div class="kpi-label">Active Promises</div><div class="kpi-val">${s.promisedCount}</div></div>
  <div class="kpi"><div class="kpi-label">Marked paid</div><div class="kpi-val">${s.collected}</div></div>
</div>
<section>
  <details>
    <summary>Connect this workspace to Claude (MCP URL)</summary>
    <p class="muted">Anyone with this URL can read and add invoices in this workspace. Do not share it publicly.</p>
    <div class="codebox">
      <code>${esc(mcpUrl)}</code>
      <button type="button" class="btn btn-sm" data-copy="${esc(mcpUrl)}">Copy MCP URL</button>
    </div>
    <ol class="steps">
      <li>In <strong>Claude</strong> (Settings &rarr; Connectors &rarr; Add custom connector), paste the MCP URL above.</li>
      <li>Try: <em>"Check my invoices and tell me who to chase today."</em></li>
      <li>Or: <em>"Create an invoice #INV-109 for Orion Tech, INR 38,000, due ${addDays(5)}, UPI demo@invalid, from PixelCraft."</em></li>
      <li>Refresh this page to review, edit, and publish what Claude drafted.</li>
    </ol>
    <form method="post" action="/reset" style="margin-top:10px">
      <button class="btn btn-ghost btn-sm">Rotate MCP link</button>
    </form>
  </details>
</section>
${cards || `<section><p class="muted">No invoices yet. Ask Claude to create one using the MCP connector above.</p></section>`}`));
}));

app.post("/start", wrap(async (req, res) => {
  const existing = keyOf(req);
  if (!(await activeWs(existing))) {
    const ws = id(16);
    await db.query("insert into workspaces(ws) values($1)", [ws]);
    await add(ws, {
      client: "Acme Logistics",
      business: "Your Studio",
      number: "INV-104",
      amount: 45000,
      due: addDays(-4),
      upi: "demo@invalid",
      polite: "Hi Acme team, gentle reminder that invoice INV-104 (INR 45,000) is ready here: {link}",
      firm: "Hi Acme team, INV-104 (INR 45,000) is now 4 days overdue. Please pay via UPI or share a payment date: {link}",
      final: "Final reminder for INV-104 (INR 45,000). Please confirm payment or commit a date today: {link}",
    }, { published: true, views: 3 });

    await add(ws, {
      client: "Kora Retail",
      business: "Your Studio",
      number: "INV-105",
      amount: 32000,
      due: addDays(-1),
      upi: "demo@invalid",
      polite: "Hi Kora team, sharing invoice INV-105 for INR 32,000: {link}",
      firm: "Hi Kora team, following up on INV-105 (INR 32,000). You can pay or update your date here: {link}",
      final: "Final nudge on INV-105 (INR 32,000). Let us know today: {link}",
    }, { published: true, views: 1, promise: addDays(4) });

    await add(ws, {
      client: "Bloom Studio",
      business: "Your Studio",
      number: "INV-107",
      amount: 18500,
      due: addDays(3),
      upi: "demo@invalid",
      polite: "Hi Bloom team, quick reminder for INV-107 (INR 18,500) due shortly: {link}",
      firm: "Hi Bloom team, INV-107 (INR 18,500) is overdue. Pay or pick a date here: {link}",
      final: "Final follow-up for INV-107 (INR 18,500). Please respond today: {link}",
    }, { published: true, views: 2 });

    await add(ws, {
      client: "Northstar Labs",
      business: "Your Studio",
      number: "INV-101",
      amount: 24000,
      due: addDays(-12),
      upi: "demo@invalid",
      polite: "Hi Northstar team, invoice INV-101 (INR 24,000): {link}",
      firm: "Reminder for INV-101: {link}",
      final: "Final reminder for INV-101: {link}",
    }, { published: true, paid: true, views: 2 });

    setKey(req, res, ws);
  }
  res.redirect("/");
}));

app.post("/reset", wrap(async (req, res) => {
  const old = keyOf(req);
  if (old) {
    const next = id(16);
    const client = await db.connect();
    try {
      await client.query("begin");
      const revoked = await client.query("delete from workspaces where ws=$1", [old]);
      if (revoked.rowCount) {
        await client.query("insert into workspaces(ws) values($1)", [next]);
        await client.query("update invoices set ws=$2 where ws=$1", [old, next]);
        setKey(req, res, next);
      } else {
        res.clearCookie("ws");
      }
      await client.query("commit");
    } catch (err) {
      await client.query("rollback");
      throw err;
    } finally {
      client.release();
    }
  }
  res.redirect("/");
}));

const mine = async (req) => {
  const r = await one(req.params.id);
  return r && r.ws === keyOf(req) && (await activeWs(r.ws)) ? r : null;
};

app.get("/edit/:id", wrap(async (req, res) => {
  const r = await mine(req);
  if (!r) return gone(res);
  const d = r.data;
  const st = status(d);
  const link = `${base(req)}/i/${r.id}`;
  const field = (k, label, type = "text") =>
    `<label>${label}<input type="${type}" ${type === "number" ? 'step="any"' : ""} name="${k}" value="${esc(d[k])}"></label>`;

  const toneCards = TONES.map((t) => {
    const msg = d[t].includes("{link}") ? d[t].replaceAll("{link}", link) : `${d[t]} ${link}`;
    return `<div class="notice">
      <div class="row" style="align-items:center">
        <strong style="text-transform:capitalize">${t} message</strong>
        <div>
          <button type="button" class="btn btn-ghost btn-sm" data-copy="${esc(msg)}">Copy text</button>
          <a class="btn btn-wa btn-sm" target="_blank" href="https://wa.me/?text=${esc(encodeURIComponent(msg))}">Send on WhatsApp</a>
        </div>
      </div>
      <p class="muted" style="margin-top:8px">${esc(msg)}</p>
    </div>`;
  }).join("");

  res.send(page(`${d.number} — ChaseFlow`, `
<header class="top">
  <a href="/" class="btn btn-ghost btn-sm">&larr; All invoices</a>
  <span class="badge ${badgeClass(st)}">${esc(st)}</span>
</header>
<section>
  <div class="row">
    <div>
      <h1>${esc(d.client)} <span class="muted">${esc(d.number)}</span></h1>
      <p class="muted">${d.views} page ${d.views === 1 ? "view" : "views"}${d.promise ? ` · Promised ${esc(d.promise)}` : ""}</p>
    </div>
    <div class="sum" style="font-size:1.65rem">${money(d)}</div>
  </div>
  <form method="post">
    <div class="grid2">
      ${field("client", "Client name")}
      ${field("business", "Your business name")}
      ${field("number", "Invoice number")}
      ${field("amount", "Amount", "number")}
      ${field("currency", "Currency (3-letter, e.g. INR)")}
      ${field("due", "Due date (YYYY-MM-DD)", "date")}
    </div>
    ${field("upi", "UPI ID (optional, for INR 1-tap pay)")}
    ${TONES.map((t) => `<label>${t[0].toUpperCase() + t.slice(1)} reminder (use {link} where the URL goes)<textarea name="${t}" rows="2">${esc(d[t])}</textarea></label>`).join("")}
    <div style="margin-top:8px">
      <button name="do" value="save" class="btn-ghost">Save changes</button>
      <button name="do" value="publish">Save &amp; publish</button>
      <button name="do" value="paid" class="btn-wa">Save &amp; mark paid</button>
    </div>
  </form>
</section>
<section>
  <h2>Client link &amp; WhatsApp reminders</h2>
  ${d.published ? `
    <div class="codebox">
      <a target="_blank" href="${link}"><code>${esc(link)}</code></a>
      <button type="button" class="btn btn-sm" data-copy="${esc(link)}">Copy link</button>
    </div>
    <p class="muted">Views count page loads, not unique or verified clients. Your own visits in this browser are excluded.</p>
    ${toneCards}
  ` : `<p class="muted">Click <strong>Save &amp; publish</strong> above to activate the client payment page and WhatsApp links.</p>`}
</section>`));
}));

app.post("/edit/:id", wrap(async (req, res) => {
  const r = await mine(req);
  if (!r) return gone(res);
  const p = Invoice.safeParse({ ...req.body, amount: Number(req.body.amount) });
  if (!p.success) {
    return res.status(400).send(page("Check the form", `<section><h1>Check these fields</h1><p class="muted">${esc(p.error.issues.map((i) => `${i.path[0]} (${i.message})`).join(", "))}</p><a class="btn" href="/edit/${r.id}">Go back</a></section>`));
  }
  await patch(r.id, {
    ...p.data,
    ...(req.body.do === "publish" && { published: true }),
    ...(req.body.do === "paid" && { published: true, paid: true }),
  });
  res.redirect(`/edit/${r.id}`);
}));

app.get("/i/:id", wrap(async (req, res) => {
  const r = await one(req.params.id);
  if (!r?.data.published) return gone(res);
  const d = r.data;
  const ua = req.get("user-agent") || "";
  if (keyOf(req) !== r.ws && !BOT_UA.test(ua)) {
    await db.query("update invoices set data = jsonb_set(data,'{views}', to_jsonb((data->>'views')::int + 1)) where id=$1", [r.id]);
  }

  const pay = `upi://pay?pa=${encodeURIComponent(d.upi)}&pn=${encodeURIComponent(d.business)}&am=${d.amount}&cu=INR&tn=${encodeURIComponent(`Invoice ${d.number}`)}`;
  const isOverdue = !d.paid && d.due < today();

  res.send(page(`Invoice ${d.number} from ${d.business}`, `
<section class="hero">
  <div class="row">
    <span class="muted">Invoice <strong>${esc(d.number)}</strong> from <strong>${esc(d.business)}</strong></span>
    <span class="badge ${d.paid ? "badge-green" : isOverdue ? "badge-red" : "badge-blue"}">${d.paid ? "Paid" : isOverdue ? "Overdue" : "Payment Due"}</span>
  </div>
  <p class="muted" style="margin-top:8px">Billed to ${esc(d.client)}</p>
  <div class="sum">${money(d)}</div>
  <p class="muted">Due date: <strong>${esc(d.due)}</strong></p>

  ${d.paid ? `
    <div class="notice" style="border-left-color:#16a34a;margin-top:16px">
      <strong>Marked as paid.</strong> The sender recorded this manually.
    </div>
  ` : `
    ${d.upi === "demo@invalid" ? `<div class="notice"><strong>Demo payment data.</strong> No money can be paid here.</div>` : ""}
    ${d.upi && d.upi !== "demo@invalid" && d.currency === "INR" ? `
      <div style="margin-top:16px">
        <a class="btn" href="${esc(pay)}">Pay via UPI App</a>
        <div class="codebox">
          <span>UPI ID: <code>${esc(d.upi)}</code></span>
          <button type="button" class="btn btn-ghost btn-sm" data-copy="${esc(d.upi)}">Copy UPI ID</button>
        </div>
      </div>
    ` : ""}

    <form method="post" style="margin-top:18px;padding-top:14px;border-top:1px solid var(--line)">
      <label>Can't pay right now? Commit a payment date
        <input type="date" name="date" min="${today()}" value="${esc(d.promise >= today() ? d.promise : "")}" required>
      </label>
      <button class="btn-ghost">Send payment date</button>
    </form>
    ${d.promise ? `<div class="notice"><strong>Payment date recorded:</strong> ${esc(d.promise)}</div>` : ""}
  `}
</section>`));
}));

app.post("/i/:id", wrap(async (req, res) => {
  const r = await one(req.params.id);
  if (!r?.data.published || r.data.paid) return gone(res);
  if (/^\d{4}-\d{2}-\d{2}$/.test(req.body.date) && req.body.date >= today()) {
    await patch(r.id, { promise: req.body.date });
  }
  res.redirect(`/i/${r.id}`);
}));

function mcp(ws, url) {
  const s = new McpServer({ name: "chaseflow", version: "1.0.0" });
  const text = (v) => ({ content: [{ type: "text", text: JSON.stringify(v) }] });

  s.registerTool(
    "create_invoice",
    {
      description: "Save an unpaid invoice as a draft with three reminder messages. Put {link} where the payment page link goes. The user reviews and publishes it in ChaseFlow.",
      inputSchema: shape,
    },
    async (a) => {
      const i = await add(ws, a);
      return text({ saved: "draft", id: i, review_url: `${url}/edit/${i}` });
    },
  );

  s.registerTool(
    "list_invoices",
    {
      description: "List all invoices with status, views, due dates, and client-promised payment dates. Use this to decide whom to chase.",
      inputSchema: {},
    },
    async () => {
      const rows = await all(ws);
      return text({
        today: today(),
        summary: summarize(rows),
        invoices: rows.map((r) => ({ id: r.id, status: status(r.data), ...r.data })),
      });
    },
  );

  s.registerTool(
    "update_reminder",
    {
      description: "Rewrite one reminder message (polite, firm, or final) for an existing invoice.",
      inputSchema: { id: z.string(), tone: z.enum(TONES), message: z.string().trim().max(1000) },
    },
    async (a) => {
      if ((await one(a.id))?.ws !== ws) return { ...text("Invoice not found"), isError: true };
      await patch(a.id, { [a.tone]: a.message });
      return text({ updated: `${url}/edit/${a.id}` });
    },
  );

  return s;
}

app.options("/mcp/:ws", (_req, res) => {
  res.set({
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Accept, Mcp-Session-Id, MCP-Protocol-Version",
  }).sendStatus(204);
});

app.all("/mcp/:ws", wrap(async (req, res) => {
  if (!/^[a-f0-9]{32}$/.test(req.params.ws)) return res.sendStatus(404);
  if (!(await activeWs(req.params.ws))) return res.sendStatus(404);
  if (req.method !== "POST") {
    return res.set("Allow", "POST, OPTIONS").sendStatus(405);
  }
  res.set("Access-Control-Allow-Origin", "*");
  const t = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  const s = mcp(req.params.ws, base(req));
  res.on("close", () => {
    t.close();
    s.close();
  });
  await s.connect(t);
  await t.handleRequest(req, res, req.body);
}));

app.use((err, _req, res, _next) => {
  console.error(err);
  res.status(500).send("Something went wrong. Try again.");
});

export default app;

if (!process.env.VERCEL) {
  const port = Number(process.env.PORT) || 3000;
  app.listen(port, () => console.log(`ChaseFlow listening on :${port}`));
}
