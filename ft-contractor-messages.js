// === The Finishing Touch: Contractor Messages (contractor-dashboard add-on) ===
//
// The crew's conversation with The Finishing Touch. Ivy answers what she can
// and passes anything else to Richelle, exactly as she does for clients, and
// Richelle sees the thread in the admin Messages tab.
//
// Self contained: injects its own "Messages" nav and view. A job card button
// with data-msg-job opens it with a note about that job already started.

import { auth } from "./ft-firebase.js";
import { onAuthStateChanged } from "https://www.gstatic.com/firebasejs/10.13.1/firebase-auth.js";

const IVY_URL = "https://ivy-591177706994.us-central1.run.app";

const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => (
  { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]
));

function stamp(ms) {
  if (!ms) return "";
  return new Date(ms).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

async function ivy(path, body) {
  const user = auth.currentUser;
  if (!user) throw new Error("Please sign in again.");
  const res = await fetch(IVY_URL + path, {
    method: body ? "POST" : "GET",
    headers: { Authorization: "Bearer " + await user.getIdToken(), "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.ok === false) throw new Error(data.error || "That didn't go through. Please try again.");
  return data;
}

let view = null;
let messages = [];

function injectUI() {
  if (document.getElementById("view-messages")) return true;
  const appScreen = document.getElementById("appScreen");
  const rail = document.querySelector(".rail-nav");
  if (!appScreen || !rail) return false;

  const style = document.createElement("style");
  style.textContent = `
    #view-messages .cm-thread{display:flex;flex-direction:column;gap:10px;margin:14px 0;padding:14px;border:1px solid var(--line,#e8e0d8);border-radius:16px;background:#fcf8f2;max-height:55vh;overflow:auto}
    #view-messages .cm-msg{max-width:82%;padding:9px 12px;border-radius:14px;font-size:14px;line-height:1.45;white-space:pre-wrap;word-wrap:break-word}
    #view-messages .cm-msg.me{align-self:flex-end;background:#3a2214;color:#fff}
    #view-messages .cm-msg.tft{align-self:flex-start;background:#fff;border:1px solid #eadfd2}
    #view-messages .cm-meta{font-size:11px;opacity:.7;margin-top:4px}
    #view-messages .cm-empty{color:#8c7564;font-size:14px;text-align:center;padding:18px 6px}
    #view-messages textarea{box-sizing:border-box;width:100%;min-height:80px;padding:10px 12px;border:1px solid #d8cdc0;border-radius:12px;font:inherit;font-size:15px;resize:vertical;background:#fff}
    #view-messages .cm-row{display:flex;gap:10px;align-items:center;justify-content:flex-end;margin-top:8px}
    #view-messages .cm-status{margin-right:auto;font-size:13px;color:#7d4f59}
    @media (max-width:820px){#view-messages .cm-thread{max-height:none}}`;
  document.head.appendChild(style);

  view = document.createElement("div");
  view.id = "view-messages";
  view.className = "app-card appview";
  view.innerHTML = `
    <p class="mini-kicker">Messages</p>
    <h2 class="screen-title">Messages</h2>
    <p class="screen-copy">Questions about a job, access, timing or pay. Write in English or Spanish.</p>
    <div class="cm-thread" id="cmThread"><div class="cm-empty">Loading…</div></div>
    <textarea id="cmText" placeholder="Write a message"></textarea>
    <div class="cm-row"><span class="cm-status" id="cmStatus"></span><button class="btn btn-primary" id="cmSend" type="button">Send</button></div>`;
  appScreen.appendChild(view);

  const mkBtn = (cls) => { const b = document.createElement("button"); b.className = cls; b.dataset.view = "messages"; b.type = "button"; return b; };
  const railBtn = mkBtn("navbtn");
  railBtn.innerHTML = `<span class="ico">M</span>Messages`;
  const after = rail.querySelector('[data-view="schedule"]') || rail.querySelector('[data-view="jobs"]');
  if (after && after.nextSibling) rail.insertBefore(railBtn, after.nextSibling); else rail.appendChild(railBtn);

  let bBtn = null;
  const bottom = document.querySelector(".bottom-nav");
  if (bottom) {
    bBtn = mkBtn("");
    bBtn.innerHTML = `<span class="bico"></span>Msgs`;
    const bj = bottom.querySelector('[data-view="schedule"]') || bottom.querySelector('[data-view="jobs"]');
    if (bj && bj.nextSibling) bottom.insertBefore(bBtn, bj.nextSibling); else bottom.appendChild(bBtn);
  }
  [railBtn, bBtn].filter(Boolean).forEach((b) => b.addEventListener("click", () => show()));

  view.querySelector("#cmSend").addEventListener("click", send);

  // "Message Admin" on a job card.
  document.addEventListener("click", (e) => {
    const b = e.target.closest("[data-msg-job]");
    if (!b) return;
    e.preventDefault();
    const about = b.getAttribute("data-msg-about") || "";
    show(about ? `About ${about}: ` : "");
  });
  return true;
}

function show(prefill) {
  document.querySelectorAll("[data-view]").forEach((b) => b.classList.toggle("active", b.dataset.view === "messages"));
  document.querySelectorAll(".appview").forEach((p) => p.classList.toggle("active", p.id === "view-messages"));
  const t = document.getElementById("topTitle"); if (t) t.textContent = "Messages";
  const ta = view.querySelector("#cmText");
  if (prefill && !ta.value) ta.value = prefill;
  load();
  if (prefill) { ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length); }
}

function draw() {
  const box = view.querySelector("#cmThread");
  if (!messages.length) {
    box.innerHTML = `<div class="cm-empty">No messages yet. Say hello any time.</div>`;
    return;
  }
  box.innerHTML = messages.map((m) => `
    <div class="cm-msg ${m.from === "me" ? "me" : "tft"}">${esc(m.body)}<div class="cm-meta">${m.from === "me" ? "You" : "The Finishing Touch"} · ${esc(stamp(m.at))}</div></div>`).join("");
  box.scrollTop = box.scrollHeight;
}

async function load() {
  try {
    const data = await ivy("/portal/messages");
    messages = data.messages || [];
    draw();
  } catch (err) {
    if (!messages.length) view.querySelector("#cmThread").innerHTML = `<div class="cm-empty">${esc(err.message)}</div>`;
  }
}

async function send() {
  const ta = view.querySelector("#cmText");
  const btn = view.querySelector("#cmSend");
  const status = view.querySelector("#cmStatus");
  const text = ta.value.trim();
  if (!text) return;
  btn.disabled = true;
  status.textContent = "Sending…";
  messages.push({ from: "me", body: text, at: Date.now() });
  draw();
  ta.value = "";
  try {
    await ivy("/portal/messages", { text });
    status.textContent = "";
  } catch (err) {
    status.textContent = err.message;
  } finally {
    btn.disabled = false;
    load();
  }
}

function start() {
  // The app screen appears once the contractor is signed in and active.
  if (!injectUI()) { setTimeout(start, 500); return; }
  onAuthStateChanged(auth, (user) => {
    if (!user) return;
    setInterval(() => {
      if (!document.hidden && view.classList.contains("active")) load();
    }, 20000);
  });
}

if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start);
else start();
