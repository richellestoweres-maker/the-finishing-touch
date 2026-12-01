// === The Finishing Touch: Payments (admin dashboard add-on) ===
//
// The Payments tab: what clients owe, what came in, and finished jobs still
// waiting on an invoice. Square stays where invoices live; this reads them
// through Ivy, and Send now / Hold work the same as the 4:30 text.
//
// Self contained: fills #panel-payments. admin-dashboard.html only needs
// <script type="module" src="ft-payments.js"></script>

import { auth } from "./ft-firebase.js";
import { onAuthStateChanged } from "https://www.gstatic.com/firebasejs/10.13.1/firebase-auth.js";

const IVY_URL = "https://ivy-591177706994.us-central1.run.app";
const SQUARE_INVOICES = "https://app.squareup.com/dashboard/invoices";

const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => (
  { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]
));
const dollars = (cents) => "$" + (Number(cents || 0) / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const price = (n) => "$" + Number(n || 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

function todayYmd() {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Chicago", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
}
function shortDate(v) {
  if (!v) return "";
  const d = /^\d{4}-\d{2}-\d{2}$/.test(v) ? new Date(`${v}T12:00:00Z`) : new Date(v);
  if (isNaN(d)) return "";
  return d.toLocaleDateString("en-US", { timeZone: /^\d{4}-\d{2}-\d{2}$/.test(v) ? "UTC" : "America/Chicago", month: "short", day: "numeric" });
}
const daysBetween = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / 86400000);

async function ivy(path, body) {
  const user = auth.currentUser;
  if (!user) throw new Error("Sign in first.");
  const res = await fetch(IVY_URL + path, {
    method: body ? "POST" : "GET",
    headers: { Authorization: `Bearer ${await user.getIdToken()}`, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.ok) throw new Error(data.error || `Ivy said ${res.status}`);
  return data;
}

const CSS = `
html[data-ft-tab="payments"] .bar,body:has(#panel-payments.active) .bar{display:none !important}
#ftPay{text-align:left;display:flex;flex-direction:column;gap:16px}
#ftPay .tiles{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:12px}
#ftPay .tile{background:#fffdfb;border:1px solid var(--portal-line,#e2d4c0);border-radius:16px;padding:14px 16px}
#ftPay .tile b{display:block;font-family:"Playfair Display",serif;font-size:1.5rem;color:var(--portal-ink,#2b1a10);line-height:1.2}
#ftPay .tile span{font-size:12.5px;color:#8c7564}
#ftPay .tile.warn b{color:#9a3b3b}
#ftPay .box{background:#fffdfb;border:1px solid var(--portal-line,#e2d4c0);border-radius:18px;padding:14px 18px}
#ftPay h3{font-family:"Playfair Display",serif;font-size:1.12rem;margin:0 0 6px;color:var(--portal-ink,#2b1a10)}
#ftPay .row{display:grid;grid-template-columns:1fr auto;gap:2px 12px;padding:11px 0;border-top:1px solid #f0e7da;align-items:center}
#ftPay .row:first-of-type{border-top:0}
#ftPay .who{font-weight:700;color:var(--portal-ink,#2b1a10)}
#ftPay .what{font-size:13px;color:#7a6a5d}
#ftPay .amt{font-weight:700;text-align:right;color:var(--portal-ink,#2b1a10)}
#ftPay .side{display:flex;gap:6px;justify-content:flex-end;flex-wrap:wrap;align-items:center}
#ftPay .pill{font-size:11.5px;font-weight:700;padding:2px 9px;border-radius:999px;border:1px solid var(--portal-line,#e2d4c0);background:#fff}
#ftPay .pill.late{background:#fbeaea;border-color:#e8b4b4;color:#9a3b3b}
#ftPay .pill.held{background:#fff4e5;border-color:#f3d19c;color:#8a5a12}
#ftPay .pill.paid{background:#eaf3ea;border-color:#b9d6b9;color:#3e6b3e}
#ftPay .lk{font-size:12.5px;color:#3a2214}
#ftPay .pb{font:inherit;font-size:12.5px;font-weight:600;padding:6px 12px;border-radius:999px;border:1px solid #3a2214;background:#3a2214;color:#fff;cursor:pointer}
#ftPay .pb.ghost{background:#fff;color:#3a2214;border-color:var(--portal-line,#e2d4c0)}
#ftPay .pb:disabled{opacity:.5;cursor:default}
#ftPay .note{font-size:12.5px;color:#7d4f59;grid-column:1/3}
#ftPay .empty{font-size:13.5px;color:#8c7564;padding:6px 0}
#ftPay .top{display:flex;gap:10px;align-items:center;flex-wrap:wrap}
#ftPay .top input{font:inherit;font-size:14px;padding:8px 12px;border:1px solid #d8cdc0;border-radius:999px;min-width:220px;background:#fff}
#ftPay .top a{margin-left:auto;font-size:13px;color:#3a2214}
#ftPay .more{font:inherit;font-size:12.5px;background:none;border:0;color:#3a2214;text-decoration:underline;cursor:pointer;padding:8px 0 0}
@media (max-width:820px){#ftPay .tiles{grid-template-columns:repeat(2,minmax(0,1fr))}}
`;

let root = null;
let data = { invoices: [], toInvoice: [], square: "ok" };
let search = "";
let showAllPaid = false;

function bucket() {
  const today = todayYmd();
  const q = search.trim().toLowerCase();
  const match = (s) => !q || String(s).toLowerCase().includes(q);
  const inv = (data.invoices || []).filter((i) => match(`${i.client} ${i.email} ${i.title} ${i.number}`));
  const open = inv.filter((i) => i.status === "UNPAID" || i.status === "PARTIALLY_PAID" || i.status === "SCHEDULED");
  const overdue = open.filter((i) => i.due && i.due < today).sort((a, b) => a.due.localeCompare(b.due));
  const unpaid = open.filter((i) => !(i.due && i.due < today)).sort((a, b) => String(a.due).localeCompare(String(b.due)));
  const drafts = inv.filter((i) => i.status === "DRAFT");
  const paid = inv.filter((i) => i.status === "PAID").sort((a, b) => String(b.updated).localeCompare(String(a.updated)));
  const jobs = (data.toInvoice || []).filter((j) => match(`${j.client} ${j.email} ${j.service}`));
  return { today, overdue, unpaid, drafts, paid, jobs };
}

function invRow(i, today) {
  const owed = i.amountCents - i.paidCents;
  let pill = "";
  if (i.status === "PAID") pill = `<span class="pill paid">Paid ${esc(shortDate(i.updated))}</span>`;
  else if (i.status === "DRAFT") pill = `<span class="pill">Draft</span>`;
  else if (i.due && i.due < today) pill = `<span class="pill late">${daysBetween(i.due, today)} days late</span>`;
  else if (i.due) pill = `<span class="pill">Due ${esc(shortDate(i.due))}</span>`;
  if (i.status === "PARTIALLY_PAID") pill += ` <span class="pill">Part paid</span>`;
  const link = i.link ? `<a class="lk" href="${esc(i.link)}" target="_blank" rel="noopener">Open</a>` : `<a class="lk" href="${SQUARE_INVOICES}" target="_blank" rel="noopener">Square</a>`;
  return `<div class="row">
    <div><div class="who">${esc(i.client || "Client")}</div><div class="what">${esc(i.title || "Invoice")}${i.number ? ` · #${esc(i.number)}` : ""}</div></div>
    <div class="side"><span class="amt">${dollars(i.status === "PAID" ? i.paidCents : (owed > 0 ? owed : i.amountCents))}</span>${pill}${link}</div>
  </div>`;
}

function jobRow(j) {
  return `<div class="row" data-job="${esc(j.id)}">
    <div><div class="who">${esc(j.client || "Client")}</div><div class="what">${esc(j.service)}${j.date ? ` · ${esc(shortDate(j.date))}` : ""}</div></div>
    <div class="side"><span class="amt">${price(j.price)}</span>${j.held ? `<span class="pill held">Held</span>` : ""}
      ${j.problem ? "" : `<button class="pb" type="button" data-act="send">Send now</button>`}
      <button class="pb ghost" type="button" data-act="${j.held ? "unhold" : "hold"}">${j.held ? "Clear hold" : "Hold"}</button></div>
    ${j.problem ? `<div class="note">${esc(j.problem)}</div>` : ""}
    <div class="note" data-msg></div>
  </div>`;
}

function section(title, rows, emptyText, extra = "") {
  return `<div class="box"><h3>${esc(title)}</h3>${rows || `<div class="empty">${esc(emptyText)}</div>`}${extra}</div>`;
}

function render() {
  const { today, overdue, unpaid, drafts, paid, jobs } = bucket();
  const sum = (list) => list.reduce((n, i) => n + Math.max(0, i.amountCents - i.paidCents), 0);
  const monthAgo = new Date(Date.now() - 30 * 86400000).toISOString();
  const paid30 = (data.invoices || []).filter((i) => i.status === "PAID" && i.updated >= monthAgo).reduce((n, i) => n + i.paidCents, 0);
  const paidShown = showAllPaid ? paid : paid.slice(0, 10);

  root.querySelector("#payBody").innerHTML = `
    <div class="tiles">
      <div class="tile"><b>${dollars(sum(overdue) + sum(unpaid))}</b><span>Owed to you</span></div>
      <div class="tile${overdue.length ? " warn" : ""}"><b>${dollars(sum(overdue))}</b><span>Overdue${overdue.length ? `, ${overdue.length} invoice${overdue.length === 1 ? "" : "s"}` : ""}</span></div>
      <div class="tile"><b>${dollars(paid30)}</b><span>Paid, last 30 days</span></div>
      <div class="tile"><b>${drafts.length}</b><span>Drafts not sent</span></div>
    </div>
    ${section("Ready to invoice", jobs.map(jobRow).join(""), "Nothing waiting. Finished jobs show here until their invoice goes out.",
      jobs.length ? `<div class="empty">Anything not held goes out at 5 pm on weekdays.</div>` : "")}
    ${section("Overdue", overdue.map((i) => invRow(i, today)).join(""), "Nothing overdue.")}
    ${section("Unpaid", unpaid.map((i) => invRow(i, today)).join(""), "No open invoices.")}
    ${drafts.length ? section("Drafts", drafts.map((i) => invRow(i, today)).join(""), "") : ""}
    ${section("Paid recently", paidShown.map((i) => invRow(i, today)).join(""), "No payments in the last few months.",
      paid.length > 10 ? `<button class="more" type="button" data-more>${showAllPaid ? "Show fewer" : `Show all ${paid.length}`}</button>` : "")}
    ${data.square && data.square !== "ok" ? `<div class="empty">Square: ${esc(data.square)}</div>` : ""}`;

  root.querySelector("[data-more]")?.addEventListener("click", () => { showAllPaid = !showAllPaid; render(); });
  root.querySelectorAll("[data-job]").forEach((row) => {
    row.querySelectorAll("[data-act]").forEach((b) => b.addEventListener("click", async () => {
      const act = b.dataset.act;
      const msg = row.querySelector("[data-msg]");
      if (act === "send" && !confirm("Send this invoice to the client now?")) return;
      row.querySelectorAll("button").forEach((x) => { x.disabled = true; });
      msg.textContent = act === "send" ? "Sending…" : "Saving…";
      try {
        const r = await ivy(`/payments/jobs/${encodeURIComponent(row.dataset.job)}`, { action: act });
        msg.textContent = r.result || "";
        await load();
      } catch (err) {
        msg.textContent = err.message;
        row.querySelectorAll("button").forEach((x) => { x.disabled = false; });
      }
    }));
  });

  // Badge on the Payments tab for anything overdue.
  const tab = document.querySelector('.tabbtn[data-tab="payments"]');
  const late = (data.invoices || []).filter((i) => (i.status === "UNPAID" || i.status === "PARTIALLY_PAID") && i.due && i.due < today).length;
  if (tab) { if (late) tab.setAttribute("data-count", String(late)); else tab.removeAttribute("data-count"); }
}

async function load() {
  try {
    data = await ivy("/payments/overview");
    render();
  } catch (err) {
    root.querySelector("#payBody").innerHTML = `<div class="empty">Couldn't load payments: ${esc(err.message)}</div>`;
  }
}

function mount() {
  const panel = document.getElementById("panel-payments");
  if (!panel || document.getElementById("ftPay")) return false;
  const style = document.createElement("style");
  style.textContent = CSS;
  document.head.appendChild(style);
  // The old "Future Stripe" placeholder card is replaced by this.
  [...panel.querySelectorAll(":scope > .card")].forEach((c) => { c.style.display = "none"; });

  root = document.createElement("div");
  root.id = "ftPay";
  root.innerHTML = `
    <div class="top"><input type="search" id="paySearch" placeholder="Search by client"><a href="${SQUARE_INVOICES}" target="_blank" rel="noopener">Open Square invoices</a></div>
    <div id="payBody"><div class="empty">Loading…</div></div>`;
  panel.insertBefore(root, panel.firstChild);
  root.querySelector("#paySearch").addEventListener("input", (e) => { search = e.target.value; render(); });

  const tab = document.querySelector('.tabbtn[data-tab="payments"]');
  if (tab) tab.addEventListener("click", () => load());
  return true;
}

function start() {
  if (!mount()) return;
  onAuthStateChanged(auth, (user) => { if (user) load(); });
}

if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start);
else start();
