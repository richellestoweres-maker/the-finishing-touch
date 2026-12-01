// === The Finishing Touch: Calendar (admin dashboard add-on) ===
//
// The top of the Calendar tab: requests waiting on Richelle, then a week or
// month calendar that puts Square appointments, TFT jobs and requested days
// side by side. Requests are answered here: confirm a time, offer other
// times for the client to pick, or close them out. Ivy tells the client.
//
// Self contained: mounts at the top of #panel-calendar. admin-dashboard.html
// only needs <script type="module" src="ft-calendar.js"></script>

import { auth } from "./ft-firebase.js";
import { onAuthStateChanged } from "https://www.gstatic.com/firebasejs/10.13.1/firebase-auth.js";

const IVY_URL = "https://ivy-591177706994.us-central1.run.app";
const WINDOWS = [
  ["morning", "Morning (8 to 12)"], ["midday", "Midday (11 to 2)"], ["afternoon", "Afternoon (12 to 4)"],
  ["evening", "Evening (4 to 7)"], ["anytime", "Anytime that day"]
];
const winLabel = (w) => (WINDOWS.find((x) => x[0] === w) || [w, w || ""])[1];
const TYPES = {
  new_booking: "New booking", reschedule: "Reschedule", ask_availability: "Availability question",
  cancel_or_move: "Cancel or move", service_question: "Question"
};

const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => (
  { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]
));

/* ---------------- dates, all as YYYY-MM-DD in Texas ---------------- */

function todayYmd() {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Chicago", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
}
const toDate = (ymd) => new Date(`${ymd}T12:00:00Z`);
function addDays(ymd, n) { const d = toDate(ymd); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); }
function mondayOf(ymd) { const dow = (toDate(ymd).getUTCDay() + 6) % 7; return addDays(ymd, -dow); }
const fmt = (ymd, opts) => toDate(ymd).toLocaleDateString("en-US", { timeZone: "UTC", ...opts });
const pretty = (ymd) => fmt(ymd, { weekday: "short", month: "short", day: "numeric" });

function shortName(n) {
  const parts = String(n || "").trim().split(/\s+/).filter(Boolean);
  if (parts.length < 2) return parts[0] || "";
  return `${parts[0]} ${parts[parts.length - 1][0].toUpperCase()}.`;
}

/** "14:30" from a time input, into "2:30 PM". */
function clock(v) {
  const m = String(v || "").match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return "";
  const h = Number(m[1]);
  return `${h % 12 || 12}:${m[2]} ${h < 12 ? "AM" : "PM"}`;
}
/** "8:30 AM" back into "08:30" for a time input. */
function unclock(v) {
  const m = String(v || "").match(/^(\d{1,2}):(\d{2})\s*(AM|PM)$/i);
  if (!m) return "";
  let h = Number(m[1]) % 12;
  if (/pm/i.test(m[3])) h += 12;
  return `${String(h).padStart(2, "0")}:${m[2]}`;
}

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

/* ---------------- look ---------------- */

const CSS = `
#ftCal{text-align:left;display:flex;flex-direction:column;gap:16px;margin-bottom:18px}
html[data-ft-tab="calendar"] .bar,body:has(#panel-calendar.active) .bar{display:none !important}
#ftCal .cal-card{background:#fffdfb;border:1px solid var(--portal-line,#e2d4c0);border-radius:18px;padding:16px 18px}
#ftCal h3{font-family:"Playfair Display",serif;font-size:1.15rem;margin:0 0 10px;color:var(--portal-ink,#2b1a10)}
#ftCal .rq{border:1px solid #eadfd2;border-radius:14px;padding:12px 14px;margin-top:10px;background:#fff}
#ftCal .rq-top{display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap;align-items:baseline}
#ftCal .rq-who{font-weight:700;color:var(--portal-ink,#2b1a10)}
#ftCal .rq-type{font-size:12px;padding:2px 9px;border-radius:999px;border:1px solid var(--portal-line,#e2d4c0);margin-left:6px;font-weight:600}
#ftCal .rq-wait{font-size:12px;padding:2px 9px;border-radius:999px;background:#fff4e5;border:1px solid #f3d19c;color:#8a5a12;font-weight:700}
#ftCal .rq-line{font-size:13.5px;color:#5e4d40;margin-top:4px}
#ftCal .rq-notes{font-size:13.5px;margin-top:6px;padding:8px 10px;background:#fbf6ef;border-radius:10px}
#ftCal .rq-acts{display:flex;gap:8px;flex-wrap:wrap;margin-top:10px}
#ftCal .cb{font:inherit;font-size:13px;font-weight:600;padding:7px 14px;border-radius:999px;border:1px solid #3a2214;background:#3a2214;color:#fff;cursor:pointer}
#ftCal .cb.ghost{background:#fff;color:#3a2214;border-color:var(--portal-line,#e2d4c0)}
#ftCal .cb:disabled{opacity:.5;cursor:default}
#ftCal .rq-form{margin-top:10px;padding-top:10px;border-top:1px dashed #e2d4c0;display:grid;gap:8px}
#ftCal .rq-row{display:flex;gap:8px;flex-wrap:wrap;align-items:center}
#ftCal input,#ftCal select,#ftCal textarea{font:inherit;font-size:14px;padding:8px 10px;border:1px solid #d8cdc0;border-radius:10px;background:#fff}
#ftCal textarea{width:100%;box-sizing:border-box;min-height:56px;resize:vertical}
#ftCal .rq-msg{font-size:12.5px;color:#7d4f59;min-height:1em}
#ftCal .cal-bar{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:12px}
#ftCal .cal-title{font-family:"Playfair Display",serif;font-size:1.15rem;margin-right:auto;color:var(--portal-ink,#2b1a10)}
#ftCal .seg{display:inline-flex;border:1px solid var(--portal-line,#e2d4c0);border-radius:999px;overflow:hidden}
#ftCal .seg button{font:inherit;font-size:13px;font-weight:600;padding:6px 13px;border:0;background:#fff;color:#3a2214;cursor:pointer}
#ftCal .seg button.on{background:#3a2214;color:#fff}
#ftCal .nav{font:inherit;font-size:16px;width:32px;height:32px;border-radius:50%;border:1px solid var(--portal-line,#e2d4c0);background:#fff;cursor:pointer;color:#3a2214}
#ftCal .week{display:grid;gap:10px}
#ftCal .day{border:1px solid #eadfd2;border-radius:14px;background:#fcf8f2;min-height:140px;display:flex;flex-direction:column}
#ftCal .day.today{border-color:#3a2214;box-shadow:inset 0 0 0 1px #3a2214}
#ftCal .day.closed{background:repeating-linear-gradient(45deg,#f5efe6,#f5efe6 8px,#efe7dc 8px,#efe7dc 16px)}
#ftCal .day-h{display:flex;justify-content:space-between;align-items:baseline;padding:9px 10px 6px;border-bottom:1px solid #eadfd2}
#ftCal .day-h strong{font-size:13.5px;color:var(--portal-ink,#2b1a10)}
#ftCal .day-x{font:inherit;font-size:11px;background:none;border:0;color:#8c7564;text-decoration:underline;cursor:pointer;padding:0 10px 8px;margin-top:auto;align-self:flex-start}
#ftCal .day-b{padding:8px;display:flex;flex-direction:column;gap:6px}
#ftCal .ev{border-radius:10px;padding:6px 8px;font-size:12.5px;line-height:1.35;background:#fff;border:1px solid #eadfd2}
#ftCal .ev .t{font-weight:700}
#ftCal .ev .s{color:#7a6a5d;font-size:11.5px}
#ftCal .ev.tft{border-left:4px solid #3a2214}
#ftCal .ev.square{border-left:4px solid #b79a73}
#ftCal .ev.req{border:1px dashed #c9a46a;background:#fffaf1}
#ftCal .closed-tag{font-size:11px;font-weight:700;color:#7d4f59}
#ftCal .key{display:flex;gap:14px;flex-wrap:wrap;font-size:12px;color:#7a6a5d;margin-top:10px}
#ftCal .key i{display:inline-block;width:10px;height:10px;border-radius:3px;margin-right:5px;vertical-align:-1px}
#ftCal .month{display:grid;grid-template-columns:repeat(7,1fr);gap:6px}
#ftCal .mh{font-size:11.5px;font-weight:700;color:#8c7564;text-align:center;padding-bottom:2px}
#ftCal .mc{all:unset;box-sizing:border-box;min-height:84px;border:1px solid #eadfd2;border-radius:10px;background:#fcf8f2;padding:6px;cursor:pointer;display:flex;flex-direction:column;gap:3px}
#ftCal .mc.out{opacity:.45}
#ftCal .mc.today{border-color:#3a2214}
#ftCal .mc.closed{background:#efe7dc}
#ftCal .mc .n{font-size:12px;font-weight:700;color:var(--portal-ink,#2b1a10)}
#ftCal .mc .l{font-size:11px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;color:#4a3b30}
#ftCal .mc .l.req{color:#8a5a12}
#ftCal .empty{color:#8c7564;font-size:13.5px}
#ftCal .src-note{font-size:12px;color:#8c7564;margin-top:8px}
@media (max-width:820px){
  #ftCal .week{grid-template-columns:1fr !important}
  #ftCal .day{min-height:0}
  #ftCal .mc{min-height:56px}
  #ftCal .mc .l{display:none}
  #ftCal .mc .dots{display:flex;gap:3px;flex-wrap:wrap}
}
#ftCal .mc .dots{display:none}
#ftCal .mc .dots b{width:6px;height:6px;border-radius:50%;background:#3a2214;display:inline-block}
#ftCal .mc .dots b.req{background:#c9a46a}
`;

/* ---------------- state ---------------- */

let root = null;
let view = "week";
let anchor = mondayOf(todayYmd());
let data = { items: [], requests: [], closed: [], sources: {} };
let openForm = {};   // request id -> "confirm" | "offer" | "close"

function range() {
  if (view === "week") return [anchor, addDays(anchor, 6)];
  const first = anchor.slice(0, 8) + "01";
  const last = addDays(addDays(first, 32).slice(0, 8) + "01", -1);
  return [mondayOf(first), addDays(mondayOf(last), 6)];
}

async function load() {
  const [from, to] = range();
  try {
    data = await ivy(`/calendar/range?from=${from}&to=${to}`);
    render();
  } catch (err) {
    root.querySelector("#calBody").innerHTML = `<div class="empty">Couldn't load the calendar: ${esc(err.message)}</div>`;
  }
}

/* ---------------- requests ---------------- */

function wantsLine(r) {
  const bits = [];
  if (r.preferredDate) bits.push(pretty(r.preferredDate));
  const w = r.preferredWindow;
  if (w && w !== "specific") bits.push(winLabel(w));
  if (w === "specific") bits.push("time in notes");
  return bits.length ? `Wants ${bits.join(", ")}` : "Flexible on timing";
}

function slotFields(prefix, slot) {
  const s = slot || {};
  return `
    <div class="rq-row">
      <input type="date" class="${prefix}-date" value="${esc(s.date || "")}" min="${todayYmd()}">
      <select class="${prefix}-win">${WINDOWS.map(([k, l]) => `<option value="${k}"${k === (s.window || "morning") ? " selected" : ""}>${l}</option>`).join("")}</select>
      <input type="time" class="${prefix}-arr" value="${esc(s.arrivalInput || "")}" title="Arrival time (optional)">
    </div>`;
}

function prefill(r) {
  const w = r.preferredWindow || "";
  const isClock = /\d{1,2}:\d{2}\s*(AM|PM)/i.test(w);
  return {
    date: r.preferredDate || "",
    window: isClock ? "morning" : (WINDOWS.some((x) => x[0] === w) ? w : "morning"),
    arrivalInput: isClock ? unclock(w) : ""
  };
}

function requestCard(r) {
  const form = openForm[r.id];
  const canBook = !["service_question", "ask_availability"].includes(r.type) || r.preferredDate;
  const related = r.related ? `Currently ${r.related.service}, ${r.related.date ? pretty(r.related.date) : "no date yet"}${r.related.arrival ? `, ${r.related.arrival}` : (r.related.window ? `, ${winLabel(r.related.window)}` : "")}` : "";
  const offered = r.status === "options_offered" && r.options.length
    ? `<div class="rq-line">Offered: ${r.options.map((o) => esc(`${pretty(o.date)}${o.arrival ? ` ${o.arrival}` : ` ${winLabel(o.window)}`}`)).join(" · ")}</div>` : "";
  let body = "";
  if (form === "confirm") {
    body = `<div class="rq-form" data-form="confirm">${slotFields("c", prefill(r))}
      <textarea class="c-note" placeholder="Note to the client (optional)"></textarea>
      <div class="rq-row"><button class="cb" data-go="confirm" type="button">Confirm and tell client</button><button class="cb ghost" data-cancel type="button">Cancel</button><span class="rq-msg"></span></div></div>`;
  } else if (form === "offer") {
    body = `<div class="rq-form" data-form="offer">${slotFields("o1", prefill(r))}${slotFields("o2")}${slotFields("o3")}
      <textarea class="o-note" placeholder="Note to the client (optional)"></textarea>
      <div class="rq-row"><button class="cb" data-go="offer" type="button">Send these times</button><button class="cb ghost" data-cancel type="button">Cancel</button><span class="rq-msg"></span></div></div>`;
  } else if (form === "close") {
    body = `<div class="rq-form" data-form="close">
      <textarea class="x-note" placeholder="Message to the client (optional, leave blank to close quietly)"></textarea>
      <div class="rq-row"><button class="cb" data-go="close" type="button">Close request</button><button class="cb ghost" data-cancel type="button">Cancel</button><span class="rq-msg"></span></div></div>`;
  }
  return `
    <div class="rq" data-rq="${esc(r.id)}">
      <div class="rq-top">
        <div><span class="rq-who">${r.vip ? "⭐ " : ""}${esc(r.client)}</span><span class="rq-type">${esc(TYPES[r.type] || "Request")}</span></div>
        ${r.status === "options_offered" ? `<span class="rq-wait">Waiting on client</span>` : ""}
      </div>
      <div class="rq-line">${esc(r.service)} · ${esc(wantsLine(r))}</div>
      ${related ? `<div class="rq-line">${esc(related)}</div>` : ""}
      ${offered}
      ${r.notes ? `<div class="rq-notes">${esc(r.notes)}</div>` : ""}
      ${form ? body : `<div class="rq-acts">
        ${canBook ? `<button class="cb" data-open="confirm" type="button">Confirm</button><button class="cb ghost" data-open="offer" type="button">Offer times</button>` : ""}
        <button class="cb ghost" data-open="close" type="button">Close out</button>
      </div>`}
    </div>`;
}

function readSlot(box, prefix) {
  const date = box.querySelector(`.${prefix}-date`)?.value || "";
  if (!date) return null;
  return { date, window: box.querySelector(`.${prefix}-win`).value, arrival: clock(box.querySelector(`.${prefix}-arr`).value) };
}

function wireRequests() {
  root.querySelectorAll("[data-rq]").forEach((card) => {
    const id = card.dataset.rq;
    card.querySelectorAll("[data-open]").forEach((b) => b.addEventListener("click", () => { openForm[id] = b.dataset.open; renderRequests(); }));
    card.querySelectorAll("[data-cancel]").forEach((b) => b.addEventListener("click", () => { delete openForm[id]; renderRequests(); }));
    card.querySelectorAll("[data-go]").forEach((b) => b.addEventListener("click", async () => {
      const msg = card.querySelector(".rq-msg");
      const act = b.dataset.go;
      let body;
      if (act === "confirm") {
        const slot = readSlot(card, "c");
        if (!slot) { msg.textContent = "Pick a date."; return; }
        body = { action: "confirm", ...slot, note: card.querySelector(".c-note").value };
      } else if (act === "offer") {
        const options = ["o1", "o2", "o3"].map((p) => readSlot(card, p)).filter(Boolean);
        if (!options.length) { msg.textContent = "Add at least one time."; return; }
        body = { action: "offer", options, note: card.querySelector(".o-note").value };
      } else {
        body = { action: "close", note: card.querySelector(".x-note").value };
      }
      card.querySelectorAll("button").forEach((x) => { x.disabled = true; });
      msg.textContent = "Saving…";
      try {
        await ivy(`/calendar/requests/${encodeURIComponent(id)}`, body);
        delete openForm[id];
        await load();
      } catch (err) {
        msg.textContent = err.message;
        card.querySelectorAll("button").forEach((x) => { x.disabled = false; });
      }
    }));
  });
}

function renderRequests() {
  const box = root.querySelector("#calReqs");
  const list = data.requests || [];
  box.innerHTML = `<h3>Requests${list.length ? ` (${list.length})` : ""}</h3>` +
    (list.length ? list.map(requestCard).join("") : `<div class="empty">No requests waiting.</div>`);
  wireRequests();
}

/* ---------------- calendar ---------------- */

function itemsOn(ymd) {
  const items = (data.items || []).filter((i) => i.date === ymd);
  const reqs = (data.requests || []).filter((r) => r.preferredDate === ymd && r.status !== "options_offered");
  return { items, reqs };
}

function evHtml(i) {
  const name = shortName(i.title) || i.title;
  const sub = i.source === "tft"
    ? [i.service, i.sub ? `with ${i.sub}` : "No sub yet"].filter(Boolean).join(" · ")
    : [i.service, "Square"].filter(Boolean).join(" · ");
  return `<div class="ev ${i.source}" title="${esc([i.title, i.service, i.address, i.note].filter(Boolean).join("\n"))}"><div class="t">${esc(i.time)} ${esc(name)}</div><div class="s">${esc(sub)}</div></div>`;
}

function renderWeek() {
  const days = [...Array(7)].map((_, n) => addDays(anchor, n));
  const shown = days.filter((d, n) => n < 5 || itemsOn(d).items.length || itemsOn(d).reqs.length);
  const today = todayYmd();
  const closed = new Set(data.closed || []);
  return `<div class="week" style="grid-template-columns:repeat(${shown.length},minmax(0,1fr))">${shown.map((d) => {
    const { items, reqs } = itemsOn(d);
    const isClosed = closed.has(d);
    const body = items.map(evHtml).join("") +
      reqs.map((r) => `<div class="ev req"><div class="t">Requested: ${esc(shortName(r.client) || r.client)}</div><div class="s">${esc(r.service)}${r.preferredWindow && r.preferredWindow !== "specific" ? ` · ${esc(winLabel(r.preferredWindow))}` : ""}</div></div>`).join("");
    return `<div class="day${d === today ? " today" : ""}${isClosed ? " closed" : ""}">
      <div class="day-h"><strong>${esc(fmt(d, { weekday: "short", month: "short", day: "numeric" }))}</strong>
        ${isClosed ? `<span class="closed-tag">Closed</span>` : ""}</div>
      <div class="day-b">${body || ""}</div>
      <button class="day-x" type="button" data-close="${d}" data-to="${isClosed ? "0" : "1"}">${isClosed ? "Reopen" : "Close day"}</button></div>`;
  }).join("")}</div>`;
}

function renderMonth() {
  const [from, to] = range();
  const month = anchor.slice(0, 7);
  const today = todayYmd();
  const closed = new Set(data.closed || []);
  const cells = [];
  for (let d = from; d <= to; d = addDays(d, 1)) {
    const { items, reqs } = itemsOn(d);
    const lines = items.slice(0, 3).map((i) => `<span class="l">${esc(i.time)} ${esc(shortName(i.title) || i.title)}</span>`).join("") +
      (reqs.length ? `<span class="l req">${reqs.length} requested</span>` : "") +
      (items.length > 3 ? `<span class="l">+${items.length - 3} more</span>` : "");
    const dots = items.map(() => "<b></b>").join("") + reqs.map(() => '<b class="req"></b>').join("");
    cells.push(`<button class="mc${d.slice(0, 7) !== month ? " out" : ""}${d === today ? " today" : ""}${closed.has(d) ? " closed" : ""}" type="button" data-day="${d}">
      <span class="n">${Number(d.slice(8))}</span>${lines}<span class="dots">${dots}</span></button>`);
  }
  return `<div class="month">${["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].map((h) => `<div class="mh">${h}</div>`).join("")}${cells.join("")}</div>`;
}

function render() {
  renderRequests();
  // Count of new requests on the Calendar tab, shown as a badge.
  const tab = document.querySelector('.tabbtn[data-tab="calendar"]');
  const fresh = (data.requests || []).filter((r) => r.status === "new" || r.status === "client_picked").length;
  if (tab) { if (fresh) tab.setAttribute("data-count", String(fresh)); else tab.removeAttribute("data-count"); }
  const title = view === "week"
    ? `${fmt(anchor, { month: "short", day: "numeric" })} to ${fmt(addDays(anchor, 4), { month: "short", day: "numeric" })}`
    : fmt(anchor.slice(0, 8) + "15", { month: "long", year: "numeric" });
  root.querySelector("#calTitle").textContent = title;
  root.querySelectorAll(".seg button").forEach((b) => b.classList.toggle("on", b.dataset.view === view));
  const sq = data.sources && data.sources.square;
  root.querySelector("#calBody").innerHTML = (view === "week" ? renderWeek() : renderMonth()) +
    `<div class="key"><span><i style="background:#3a2214"></i>TFT job</span><span><i style="background:#b79a73"></i>Square</span><span><i style="background:#fffaf1;border:1px dashed #c9a46a"></i>Requested</span></div>` +
    (sq && sq !== "ok" ? `<div class="src-note">Square: ${esc(sq)}</div>` : "");

  root.querySelectorAll("[data-close]").forEach((b) => b.addEventListener("click", async () => {
    b.disabled = true;
    try {
      const r = await ivy("/calendar/closed", { date: b.dataset.close, closed: b.dataset.to === "1" });
      data.closed = r.closed;
      render();
    } catch (err) { alert(err.message); b.disabled = false; }
  }));
  root.querySelectorAll("[data-day]").forEach((b) => b.addEventListener("click", () => {
    view = "week";
    anchor = mondayOf(b.dataset.day);
    load();
  }));
}

/* ---------------- mount ---------------- */

function mount() {
  const panel = document.getElementById("panel-calendar");
  if (!panel || document.getElementById("ftCal")) return false;
  const style = document.createElement("style");
  style.textContent = CSS;
  document.head.appendChild(style);

  // The old "Square now, Stripe later" placeholder card is replaced by this.
  [...panel.querySelectorAll(":scope > .card")].forEach((c) => {
    if (/Open Square Calendar/i.test(c.textContent)) c.style.display = "none";
  });

  root = document.createElement("div");
  root.id = "ftCal";
  root.innerHTML = `
    <div class="cal-card" id="calReqs"><h3>Requests</h3><div class="empty">Loading…</div></div>
    <div class="cal-card">
      <div class="cal-bar">
        <span class="cal-title" id="calTitle"></span>
        <button class="nav" type="button" data-step="-1" aria-label="Back">‹</button>
        <button class="cb ghost" type="button" data-today>Today</button>
        <button class="nav" type="button" data-step="1" aria-label="Forward">›</button>
        <span class="seg"><button type="button" data-view="week">Week</button><button type="button" data-view="month">Month</button></span>
      </div>
      <div id="calBody"><div class="empty">Loading…</div></div>
    </div>`;
  panel.insertBefore(root, panel.firstChild);
  // Other add-ons on this tab draw after this one; keep the calendar on top.
  new MutationObserver(() => {
    if (panel.firstElementChild !== root) panel.insertBefore(root, panel.firstChild);
  }).observe(panel, { childList: true });

  root.querySelectorAll("[data-step]").forEach((b) => b.addEventListener("click", () => {
    const n = Number(b.dataset.step);
    if (view === "week") anchor = addDays(anchor, 7 * n);
    else {
      const d = toDate(anchor.slice(0, 8) + "15");
      d.setUTCMonth(d.getUTCMonth() + n);
      anchor = d.toISOString().slice(0, 8) + "01";
    }
    load();
  }));
  root.querySelector("[data-today]").addEventListener("click", () => {
    anchor = view === "week" ? mondayOf(todayYmd()) : todayYmd().slice(0, 8) + "01";
    load();
  });
  root.querySelectorAll(".seg button").forEach((b) => b.addEventListener("click", () => {
    view = b.dataset.view;
    anchor = view === "week" ? mondayOf(todayYmd()) : todayYmd().slice(0, 8) + "01";
    load();
  }));

  // Load when the Calendar tab is opened, and keep it fresh while it is open.
  const tab = document.querySelector('.tabbtn[data-tab="calendar"]');
  if (tab) tab.addEventListener("click", () => load());
  return true;
}

function start() {
  if (!mount()) return;
  onAuthStateChanged(auth, (user) => {
    if (!user) return;
    load();
    setInterval(() => {
      const panel = document.getElementById("panel-calendar");
      const typing = root.querySelector(".rq-form");
      if (!document.hidden && panel && panel.classList.contains("active") && !typing) load();
    }, 60000);
  });
}

if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start);
else start();
