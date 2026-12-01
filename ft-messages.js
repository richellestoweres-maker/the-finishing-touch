// === The Finishing Touch: Messages (admin dashboard add-on) ===
//
// Every conversation Ivy keeps, texts and portal together, one thread per
// person. Richelle can read a thread, send or edit Ivy's waiting drafts, or
// write back herself. Clients and contractors are both here.
//
// Self contained like ft-intake-inbox.js: it adds its own tab and panel, so
// admin-dashboard.html only needs
//   <script type="module" src="ft-messages.js"></script>

import { auth } from "./ft-firebase.js";
import { onAuthStateChanged } from "https://www.gstatic.com/firebasejs/10.13.1/firebase-auth.js";

const IVY_URL = "https://ivy-591177706994.us-central1.run.app";

const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => (
  { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]
));

function ago(ms) {
  if (!ms) return "";
  const d = new Date(ms);
  const now = new Date();
  if (d.toDateString() === now.toDateString()) {
    return d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
  }
  const days = Math.floor((now - d) / 86400000);
  if (days < 7) return d.toLocaleDateString("en-US", { weekday: "short" });
  return d.toLocaleDateString("en-US", { month: "short", day: "numeric" });
}

function stamp(ms) {
  if (!ms) return "";
  return new Date(ms).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

const KIND = { client: "Client", contractor: "Crew", prospect: "Prospect", unknown: "New number" };

/* ---------------- talking to Ivy ---------------- */

async function ivy(path, body) {
  const user = auth.currentUser;
  if (!user) throw new Error("Sign in first.");
  const token = await user.getIdToken();
  const res = await fetch(IVY_URL + path, {
    method: body ? "POST" : "GET",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.ok) throw new Error(data.error || `Ivy said ${res.status}`);
  return data;
}

/* ---------------- layout ---------------- */

const CSS = `
.tabbtn[data-tab="messages"]::before{content:"✉"}
.tabbtn[data-count]::after{content:attr(data-count);display:inline-block;min-width:18px;padding:1px 6px;margin-left:6px;border-radius:999px;background:#7d4f59;color:#fff;font-size:11px;font-weight:700;line-height:16px;text-align:center}
#panel-messages{text-align:left}
html[data-ft-tab="messages"] .bar,body:has(#panel-messages.active) .bar{display:none !important}
#panel-messages .mx{display:grid;grid-template-columns:320px 1fr;gap:16px;align-items:start}
#panel-messages .mx-col{background:#fffdfb;border:1px solid var(--portal-line,#e2d4c0);border-radius:18px;overflow:hidden}
#panel-messages .mx-filters{display:flex;gap:6px;flex-wrap:wrap;padding:12px 12px 10px;border-bottom:1px solid var(--portal-line,#e2d4c0)}
#panel-messages .mx-chip{font:inherit;font-size:12.5px;font-weight:600;padding:5px 11px;border-radius:999px;border:1px solid var(--portal-line,#e2d4c0);background:#fff;color:var(--portal-ink,#2b1a10);cursor:pointer}
#panel-messages .mx-chip.on{background:#3a2214;border-color:#3a2214;color:#fff}
#panel-messages .mx-list{max-height:68vh;overflow:auto}
#panel-messages .mx-row{all:unset;box-sizing:border-box;display:grid;grid-template-columns:1fr auto;gap:2px 10px;width:100%;padding:12px 14px;border-bottom:1px solid #f0e7da;cursor:pointer}
#panel-messages .mx-row:hover{background:#fbf6ef}
#panel-messages .mx-row.on{background:#f6efe4}
#panel-messages .mx-name{font-weight:700;color:var(--portal-ink,#2b1a10);display:flex;align-items:center;gap:7px;min-width:0}
#panel-messages .mx-name span.n{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
#panel-messages .mx-dot{width:8px;height:8px;border-radius:50%;background:#7d4f59;flex:none}
#panel-messages .mx-time{font-size:12px;color:var(--portal-muted,#8c7564)}
#panel-messages .mx-prev{grid-column:1/3;font-size:13px;color:var(--portal-muted,#8c7564);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
#panel-messages .mx-tags{grid-column:1/3;display:flex;gap:6px;flex-wrap:wrap;margin-top:3px}
#panel-messages .mx-tag{font-size:11px;padding:1px 8px;border-radius:999px;border:1px solid var(--portal-line,#e2d4c0);background:#fff;color:var(--portal-ink,#2b1a10)}
#panel-messages .mx-tag.wait{background:#fff4e5;border-color:#f3d19c;color:#8a5a12;font-weight:700}
#panel-messages .mx-empty{padding:22px 16px;color:var(--portal-muted,#8c7564);font-size:14px}
#panel-messages .mx-head{display:flex;align-items:center;gap:10px;padding:14px 16px;border-bottom:1px solid var(--portal-line,#e2d4c0)}
#panel-messages .mx-back{display:none;font:inherit;background:none;border:0;font-size:22px;line-height:1;color:var(--portal-ink,#2b1a10);cursor:pointer;padding:0 6px 0 0}
#panel-messages .mx-who{font-family:"Playfair Display",serif;font-size:1.2rem;color:var(--portal-ink,#2b1a10)}
#panel-messages .mx-sub{font-size:12.5px;color:var(--portal-muted,#8c7564)}
#panel-messages .mx-thread{padding:16px;display:flex;flex-direction:column;gap:10px;max-height:52vh;overflow:auto;background:#fcf8f2}
#panel-messages .mx-msg{max-width:78%;padding:9px 12px;border-radius:14px;font-size:14px;line-height:1.45;white-space:pre-wrap;word-wrap:break-word}
#panel-messages .mx-msg.them{align-self:flex-start;background:#fff;border:1px solid #eadfd2}
#panel-messages .mx-msg.us{align-self:flex-end;background:#3a2214;color:#fff}
#panel-messages .mx-msg.us.hold{background:#6e5646}
#panel-messages .mx-meta{font-size:11px;opacity:.7;margin-top:4px}
#panel-messages .mx-en{margin-top:6px;padding-top:6px;border-top:1px dashed rgba(0,0,0,.15);font-size:12.5px;opacity:.85}
#panel-messages .mx-draft{margin:0 16px 12px;padding:12px 14px;border-radius:14px;border:1px solid #f3d19c;background:#fffaf1}
#panel-messages .mx-draft h4{margin:0 0 4px;font-size:13px;color:#8a5a12}
#panel-messages .mx-draft .why{font-size:12.5px;color:#6b5a4d;margin-bottom:8px}
#panel-messages textarea{box-sizing:border-box;width:100%;min-height:70px;padding:10px 12px;border:1px solid #d8cdc0;border-radius:12px;font:inherit;font-size:14px;resize:vertical;background:#fff}
#panel-messages .mx-btns{display:flex;gap:8px;justify-content:flex-end;align-items:center;margin-top:8px;flex-wrap:wrap}
#panel-messages .mx-btn{font:inherit;font-size:13.5px;font-weight:600;padding:8px 16px;border-radius:999px;border:1px solid #3a2214;background:#3a2214;color:#fff;cursor:pointer}
#panel-messages .mx-btn.ghost{background:#fff;color:#3a2214;border-color:var(--portal-line,#e2d4c0)}
#panel-messages .mx-btn:disabled{opacity:.5;cursor:default}
#panel-messages .mx-reply{padding:12px 16px 16px;border-top:1px solid var(--portal-line,#e2d4c0)}
#panel-messages .mx-how{font-size:12px;color:var(--portal-muted,#8c7564);margin-right:auto}
#panel-messages .mx-status{font-size:12.5px;color:#7d4f59;min-height:1em;padding:0 16px 8px}
#panel-messages .mx-pick{padding:40px 20px;text-align:center;color:var(--portal-muted,#8c7564)}
@media (max-width:820px){
  #panel-messages .mx{grid-template-columns:1fr}
  #panel-messages .mx.open .mx-left{display:none}
  #panel-messages .mx:not(.open) .mx-right{display:none}
  #panel-messages .mx-back{display:inline-block}
  #panel-messages .mx-list{max-height:none}
  #panel-messages .mx-thread{max-height:none}
  #panel-messages .mx-msg{max-width:88%}
}
`;

let tabBtn = null;
let panel = null;

function injectUI() {
  const tabsWrap = document.querySelector(".tabs");
  const panelsWrap = document.querySelector(".panels");
  if (!tabsWrap || !panelsWrap || document.getElementById("panel-messages")) return false;

  const style = document.createElement("style");
  style.textContent = CSS;
  document.head.appendChild(style);

  tabBtn = document.createElement("button");
  tabBtn.className = "tabbtn";
  tabBtn.dataset.tab = "messages";
  tabBtn.textContent = "Messages";
  const after = tabsWrap.querySelector('.tabbtn[data-tab="intake"]') || tabsWrap.querySelector(".tabbtn");
  if (after && after.nextSibling) tabsWrap.insertBefore(tabBtn, after.nextSibling);
  else tabsWrap.appendChild(tabBtn);

  panel = document.createElement("section");
  panel.id = "panel-messages";
  panel.className = "panel";
  panel.innerHTML = `
    <div class="mx" id="mxWrap">
      <div class="mx-col mx-left">
        <div class="mx-filters" id="mxFilters">
          <button class="mx-chip on" data-f="all" type="button">All</button>
          <button class="mx-chip" data-f="needs" type="button">Needs you</button>
          <button class="mx-chip" data-f="client" type="button">Clients</button>
          <button class="mx-chip" data-f="contractor" type="button">Crew</button>
        </div>
        <div class="mx-list" id="mxList"><div class="mx-empty">Loading…</div></div>
      </div>
      <div class="mx-col mx-right" id="mxRight"><div class="mx-pick">Pick a conversation.</div></div>
    </div>`;
  panelsWrap.appendChild(panel);

  function show() {
    document.querySelectorAll(".tabbtn").forEach((t) => t.classList.toggle("active", t === tabBtn));
    document.querySelectorAll(".panel").forEach((p) => p.classList.toggle("active", p === panel));
    loadList();
  }
  tabBtn.addEventListener("click", show);
  document.querySelectorAll(".tabbtn").forEach((t) => {
    if (t !== tabBtn) t.addEventListener("click", () => {
      tabBtn.classList.remove("active");
      panel.classList.remove("active");
    });
  });

  panel.querySelector("#mxFilters").addEventListener("click", (e) => {
    const b = e.target.closest("[data-f]");
    if (!b) return;
    filter = b.dataset.f;
    panel.querySelectorAll(".mx-chip").forEach((c) => c.classList.toggle("on", c === b));
    drawList();
  });
  return true;
}

/* ---------------- the list ---------------- */

let convos = [];
let filter = "all";
let openKey = "";
let thread = null;

function needsYou(c) { return c.unread || c.waiting > 0; }

function updateBadge() {
  if (!tabBtn) return;
  const n = convos.filter(needsYou).length;
  if (n) tabBtn.setAttribute("data-count", String(n));
  else tabBtn.removeAttribute("data-count");
}

function drawList() {
  const list = panel.querySelector("#mxList");
  const shown = convos.filter((c) =>
    filter === "all" ? true
      : filter === "needs" ? needsYou(c)
      : filter === "client" ? (c.kind === "client" || c.kind === "prospect" || c.kind === "unknown")
      : c.kind === filter);
  if (!shown.length) {
    list.innerHTML = `<div class="mx-empty">${filter === "needs" ? "You're all caught up." : "No conversations yet."}</div>`;
    return;
  }
  list.innerHTML = shown.map((c) => `
    <button class="mx-row${c.key === openKey ? " on" : ""}" type="button" data-key="${esc(c.key)}">
      <span class="mx-name">${c.unread ? '<span class="mx-dot"></span>' : ""}<span class="n">${esc(c.name)}</span></span>
      <span class="mx-time">${esc(ago(c.lastAt))}</span>
      <span class="mx-prev">${c.lastDirection === "out" ? "You: " : ""}${esc(c.preview)}</span>
      <span class="mx-tags">${c.kind ? `<span class="mx-tag">${esc(KIND[c.kind] || c.kind)}</span>` : ""}${c.waiting ? `<span class="mx-tag wait">Ivy draft waiting</span>` : ""}</span>
    </button>`).join("");
  list.querySelectorAll("[data-key]").forEach((b) => b.addEventListener("click", () => openThread(b.dataset.key)));
}

async function loadList() {
  try {
    const data = await ivy("/inbox/conversations");
    convos = data.conversations || [];
    updateBadge();
    if (panel) drawList();
  } catch (err) {
    if (panel && !convos.length) panel.querySelector("#mxList").innerHTML = `<div class="mx-empty">Couldn't load messages: ${esc(err.message)}</div>`;
  }
}

/* ---------------- one thread ---------------- */

function bubble(m) {
  const us = m.from !== "them";
  const who = m.from === "them" ? "" : (m.from === "richelle" ? "You" : "Ivy");
  const via = m.channel === "portal" ? "portal" : "text";
  return `<div class="mx-msg ${us ? "us" : "them"}${m.holding ? " hold" : ""}">${esc(m.body)}${m.english ? `<div class="mx-en">${esc(m.english)}</div>` : ""}<div class="mx-meta">${who ? esc(who) + " · " : ""}${esc(via)} · ${esc(stamp(m.at))}</div></div>`;
}

function draftBox(d) {
  const foreign = d.language && d.language !== "en";
  return `
    <div class="mx-draft" data-draft="${esc(d.id)}">
      <h4>Ivy's draft, waiting on you</h4>
      <div class="why">${esc(d.reason)}${d.note ? `. ${esc(d.note)}` : ""}${foreign ? `. Sends in ${esc(d.language)} unless you change it.` : ""}</div>
      <textarea data-orig="${esc(d.english || d.body)}">${esc(d.english || d.body)}</textarea>
      <div class="mx-btns">
        <button class="mx-btn ghost" type="button" data-act="bin">Bin</button>
        <button class="mx-btn" type="button" data-act="send">Send</button>
      </div>
    </div>`;
}

function drawThread() {
  const right = panel.querySelector("#mxRight");
  if (!thread) { right.innerHTML = `<div class="mx-pick">Pick a conversation.</div>`; return; }
  const p = thread.person;
  const how = thread.replyChannel === "sms" ? "Sends by text" : "Sends to their portal";
  right.innerHTML = `
    <div class="mx-head">
      <button class="mx-back" type="button" aria-label="Back">‹</button>
      <div><div class="mx-who">${esc(p.name)}</div>
      <div class="mx-sub">${[KIND[p.kind] || "", p.phone, p.email].filter(Boolean).map(esc).join(" · ")}</div></div>
    </div>
    <div class="mx-thread" id="mxThread">${thread.messages.map(bubble).join("") || '<div class="mx-pick">No messages yet.</div>'}</div>
    <div class="mx-status" id="mxStatus"></div>
    ${thread.drafts.map(draftBox).join("")}
    <div class="mx-reply">
      <textarea id="mxText" placeholder="Write a reply"></textarea>
      <div class="mx-btns"><span class="mx-how">${how}</span><button class="mx-btn" id="mxSend" type="button">Send</button></div>
    </div>`;
  const box = right.querySelector("#mxThread");
  box.scrollTop = box.scrollHeight;

  right.querySelector(".mx-back").addEventListener("click", () => {
    openKey = ""; thread = null;
    panel.querySelector("#mxWrap").classList.remove("open");
    drawThread(); drawList();
  });

  right.querySelector("#mxSend").addEventListener("click", async (e) => {
    const ta = right.querySelector("#mxText");
    const text = ta.value.trim();
    if (!text) return;
    e.target.disabled = true;
    say("Sending…");
    try {
      await ivy(`/inbox/conversations/${encodeURIComponent(openKey)}/reply`, { text });
      ta.value = "";
      say("");
      await openThread(openKey, true);
      loadList();
    } catch (err) {
      say(err.message);
      e.target.disabled = false;
    }
  });

  right.querySelectorAll("[data-draft]").forEach((box) => {
    box.querySelectorAll("[data-act]").forEach((b) => b.addEventListener("click", async () => {
      const ta = box.querySelector("textarea");
      const act = b.dataset.act;
      box.querySelectorAll("button").forEach((x) => { x.disabled = true; });
      say(act === "send" ? "Sending…" : "");
      try {
        const text = ta.value.trim() !== ta.dataset.orig ? ta.value.trim() : "";
        await ivy(`/inbox/drafts/${encodeURIComponent(box.dataset.draft)}`, { action: act, text });
        say("");
        await openThread(openKey, true);
        loadList();
      } catch (err) {
        say(err.message);
        box.querySelectorAll("button").forEach((x) => { x.disabled = false; });
      }
    }));
  });
}

function say(t) {
  const s = panel.querySelector("#mxStatus");
  if (s) s.textContent = t;
}

async function openThread(key, quiet) {
  openKey = key;
  panel.querySelector("#mxWrap").classList.add("open");
  if (!quiet) {
    thread = null;
    panel.querySelector("#mxRight").innerHTML = `<div class="mx-pick">Loading…</div>`;
  }
  drawList();
  try {
    const data = await ivy(`/inbox/conversations/${encodeURIComponent(key)}`);
    if (openKey !== key) return;
    // Do not wipe a reply she is in the middle of typing.
    const typing = panel.querySelector("#mxText")?.value || "";
    thread = data;
    drawThread();
    if (typing) panel.querySelector("#mxText").value = typing;
    const c = convos.find((x) => x.key === key);
    if (c && c.unread) {
      c.unread = false;
      updateBadge(); drawList();
      ivy(`/inbox/conversations/${encodeURIComponent(key)}/read`, {}).catch(() => {});
    }
  } catch (err) {
    panel.querySelector("#mxRight").innerHTML = `<div class="mx-pick">Couldn't open that: ${esc(err.message)}</div>`;
  }
}

/* ---------------- start ---------------- */

function start() {
  if (!injectUI()) return;
  onAuthStateChanged(auth, (user) => {
    if (!user) return;
    loadList();
    // Keep the badge fresh, and the open thread live while it is on screen.
    setInterval(() => {
      if (document.hidden) return;
      loadList();
      const typing = panel.querySelector("#mxText")?.value;
      const editingDraft = [...panel.querySelectorAll(".mx-draft textarea")].some((t) => t === document.activeElement);
      if (openKey && panel.classList.contains("active") && !editingDraft && !typing) openThread(openKey, true);
    }, 30000);
  });
}

if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start);
else start();
