// === Ivy: the TFT calendar and booking requests ===
//
// The Calendar tab on the admin dashboard, and the answer to every scheduling
// request a client sends from their portal. Nothing books on its own:
// Richelle confirms a time, offers other times, or closes the request out.
//
//   GET  /calendar/range?from=&to=        owner: Square bookings, TFT jobs,
//                                         open requests and closed days
//   POST /calendar/requests/:id           owner: confirm, offer or close a request
//   POST /calendar/closed                 owner: mark a day closed or open
//   POST /calendar/pick                   client: pick one of the offered times
//
// A confirmed request moves the client's existing job when it is a reschedule,
// and otherwise creates a job, so it shows in the client's Bookings and in
// Jobs for a sub to be assigned. The client hears back by email and in their
// portal Messages. Subs on a moved job get a text.

import { db, FieldValue, appendMessage } from "./store.js";
import { sendSms, normalizePhone } from "./sms.js";
import { bookingsBetween, squareConfigured } from "./square.js";
import { sendClientEmail } from "./pipeline.js";

const TZ = "America/Chicago";
const CAL_DOC = db.collection("settings").doc("calendar");
const DEFAULT_CLOSED = ["2026-11-26", "2026-12-24", "2026-12-25", "2026-12-31", "2027-01-01"];
const WINDOWS = {
  morning: "Morning (8 to 12)", midday: "Midday (11 to 2)", afternoon: "Afternoon (12 to 4)",
  evening: "Evening (4 to 7)", anytime: "Anytime that day"
};
const OPEN_STATUSES = new Set(["new", "options_offered", "client_picked", ""]);
const SERVICE_LABELS = {
  cleaning: "Cleaning", organizing: "Organizing", home_reset: "Home Reset", decor: "Interior Decorating",
  holiday: "Holiday Decorating", airbnb: "Airbnb Turnover", commercial: "Commercial Cleaning", other: "Service"
};

const winLabel = (w) => WINDOWS[w] || w || "";
const serviceLabel = (s) => SERVICE_LABELS[s] || String(s || "Service").replaceAll("_", " ");
const firstName = (n) => String(n || "").trim().split(/\s+/)[0] || "there";
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

function millis(v) {
  if (!v) return 0;
  if (typeof v.toMillis === "function") return v.toMillis();
  if (v._seconds) return v._seconds * 1000;
  const t = new Date(v).getTime();
  return Number.isFinite(t) ? t : 0;
}

const isDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(String(s || ""));

function chicagoParts(iso) {
  const d = new Date(iso);
  const date = new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
  const time = d.toLocaleTimeString("en-US", { timeZone: TZ, hour: "numeric", minute: "2-digit" });
  const sort = new Intl.DateTimeFormat("en-GB", { timeZone: TZ, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(d);
  return { date, time, sort };
}

/** Midnight in Chicago on a given date, as an ISO instant. */
function chicagoMidnightIso(ymd) {
  const guess = new Date(`${ymd}T12:00:00Z`);
  const local = new Date(guess.toLocaleString("en-US", { timeZone: TZ }));
  const offset = guess.getTime() - local.getTime();
  return new Date(new Date(`${ymd}T00:00:00Z`).getTime() + offset).toISOString();
}

function addDays(ymd, n) {
  const d = new Date(`${ymd}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

function prettyDate(ymd) {
  return new Date(`${ymd}T12:00:00Z`).toLocaleDateString("en-US", { timeZone: "UTC", weekday: "long", month: "long", day: "numeric" });
}

function whenText(slot) {
  const bits = [prettyDate(slot.date)];
  if (slot.arrival) bits.push(`arriving around ${slot.arrival}`);
  else if (slot.window) bits.push(winLabel(slot.window).toLowerCase());
  return bits.join(", ");
}

/** Window order for sorting jobs that have no clock time. */
const WINDOW_SORT = { morning: "08:00", midday: "11:00", afternoon: "12:00", evening: "16:00", anytime: "07:00" };

function arrivalSort(arrival, window) {
  const m = String(arrival || "").match(/^(\d{1,2}):(\d{2})\s*(am|pm)?$/i);
  if (m) {
    let h = Number(m[1]) % 12;
    if (/pm/i.test(m[3] || "")) h += 12;
    if (!m[3] && Number(m[1]) < 7) h += 12;
    return `${String(h).padStart(2, "0")}:${m[2]}`;
  }
  return WINDOW_SORT[window] || "09:00";
}

async function closedDays() {
  const snap = await CAL_DOC.get();
  if (!snap.exists || !Array.isArray(snap.data().closedDates)) return DEFAULT_CLOSED;
  return snap.data().closedDates;
}

async function userDoc(uid) {
  if (!uid) return null;
  const s = await db.collection("users").doc(uid).get();
  return s.exists ? { id: uid, ...s.data() } : null;
}

const personName = (u) => (u && ((u.profile && u.profile.fullName) || u.fullName || u.displayName || u.name || u.email)) || "";
const personPhone = (u) => normalizePhone((u && (u.phone || u.phoneNumber || u.mobile || (u.profile && u.profile.phone))) || "");

/** The client's conversation key, the same one their portal Messages use. */
function conversationKey(uid, user) {
  return personPhone(user) || `portal:${uid}`;
}

/** Tell the client by email and in their portal Messages. */
async function tellClient(request, user, subject, lines, portalText) {
  const to = String(request.clientEmail || (user && user.email) || "").trim();
  const name = personName(user) || to;
  if (to) {
    await sendClientEmail(to, subject,
      [`Hi ${esc(firstName(name))},`, ...lines],
      { bookingRequestId: request.id });
  }
  if (request.clientUid) {
    const key = conversationKey(request.clientUid, user);
    await appendMessage(key, { direction: "out", channel: "portal", body: portalText, meta: { bookingRequestId: request.id } });
    await db.collection("conversations").doc(key).set({ portalUid: request.clientUid, portalEmail: to }, { merge: true });
  }
}

function cleanSlot(s) {
  const date = String((s && s.date) || "");
  if (!isDate(date)) return null;
  const window = WINDOWS[s.window] ? s.window : "";
  const arrival = String((s && s.arrival) || "").trim().slice(0, 12);
  return { date, window, arrival };
}

/**
 * Put a confirmed time on the books. A reschedule moves the job it is about;
 * anything else becomes a new job waiting for a sub.
 */
async function bookIt(request, slot, note) {
  const user = await userDoc(request.clientUid);
  let jobId = request.relatedJobId || "";
  let job = null;
  if (jobId) {
    const js = await db.collection("jobs").doc(jobId).get();
    job = js.exists ? js.data() : null;
    if (!job) jobId = "";
  }

  let pipelineWillEmail = false;
  if (job) {
    pipelineWillEmail = Boolean(job.ivyManaged && job.clientEmail);
    await db.collection("jobs").doc(jobId).set({
      scheduledDate: slot.date, scheduledWindow: slot.window || job.scheduledWindow || "anytime",
      arrivalTime: slot.arrival || "", schedStatus: "confirmed",
      previousSchedule: { date: job.scheduledDate || "", window: job.scheduledWindow || "", arrival: job.arrivalTime || "" },
      // Ivy's own jobs send their confirmation from the pipeline. Clearing this
      // lets it send the new time once.
      confirmationSentAt: pipelineWillEmail ? null : FieldValue.serverTimestamp(),
      bookingRequestId: request.id,
      updatedAt: FieldValue.serverTimestamp()
    }, { merge: true });

    // Anyone already on the job needs to know it moved.
    const subs = Array.isArray(job.contractorIds) ? job.contractorIds : (job.contractorId ? [job.contractorId] : []);
    for (const uid of subs) {
      const sub = await userDoc(uid);
      const phone = personPhone(sub);
      if (!phone) continue;
      const who = String(job.clientName || "").trim().split(/\s+/);
      const short = who.length > 1 ? `${who[0]} ${who[who.length - 1][0]}.` : (who[0] || "A client");
      try {
        await sendSms(phone, `Schedule change: ${short}'s ${job.serviceLabel || serviceLabel(job.serviceType)} is now ${whenText(slot)}. It's updated in your portal. Thank you!`);
      } catch (err) { console.error("[ivy] calendar sub text failed:", err.message); }
    }
  } else {
    const ref = await db.collection("jobs").add({
      clientUid: request.clientUid || "",
      clientId: request.clientUid || "",
      clientName: personName(user) || "",
      clientEmail: request.clientEmail || (user && user.email) || "",
      clientPhone: personPhone(user) || "",
      address: user && user.profile ? [user.profile.street, user.profile.unit, user.profile.city, user.profile.zip].filter(Boolean).join(", ") : "",
      zip: (user && user.profile && user.profile.zip) || "",
      serviceType: request.serviceType || "other",
      serviceLabel: serviceLabel(request.serviceType),
      summary: [serviceLabel(request.serviceType), request.notes ? `Client notes: ${String(request.notes).slice(0, 300)}` : ""].filter(Boolean).join(" | "),
      status: "open",
      workflowStatus: "pending_assignment",
      schedStatus: "confirmed",
      scheduledDate: slot.date,
      scheduledWindow: slot.window || "anytime",
      arrivalTime: slot.arrival || "",
      confirmationSentAt: FieldValue.serverTimestamp(),
      source: "booking_request",
      bookingRequestId: request.id,
      createdAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp()
    });
    jobId = ref.id;
  }

  await db.collection("bookingRequests").doc(request.id).set({
    status: "confirmed",
    confirmed: slot,
    confirmNote: note || "",
    jobId,
    handledAt: FieldValue.serverTimestamp(),
    updatedAt: FieldValue.serverTimestamp()
  }, { merge: true });

  if (!pipelineWillEmail) {
    const service = (job && (job.serviceLabel || job.serviceType)) || serviceLabel(request.serviceType);
    const lines = [
      `You're all set! Your ${esc(service)} is booked for <strong>${esc(whenText(slot))}</strong>.`,
      note ? esc(note) : "",
      `If anything changes, just reply to this email or send us a message in your client portal.`
    ].filter(Boolean);
    await tellClient(request, user, `You're booked: ${service}, ${prettyDate(slot.date)}`, lines,
      `You're booked for ${whenText(slot)}.${note ? ` ${note}` : ""} See you then!`);
  }
  return jobId;
}

/* ------------------------------------------------------------------ */

export function registerCalendar(app, { signedInOwner, signedInUser, origins, notifyOwner }) {
  app.use("/calendar", (req, res, next) => {
    const origin = req.header("Origin") || "";
    if (origins.has(origin)) {
      res.set("Access-Control-Allow-Origin", origin);
      res.set("Vary", "Origin");
      res.set("Access-Control-Allow-Headers", "Authorization, Content-Type");
      res.set("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    }
    if (req.method === "OPTIONS") return res.status(204).end();
    next();
  });

  async function ownerOnly(req, res) {
    let who = null;
    try { who = await signedInOwner(req); } catch { /* not signed in */ }
    if (!who) res.status(403).json({ ok: false, error: "Sign in to the dashboard as the owner first." });
    return who;
  }

  /* ---------------- What is on the calendar ---------------- */

  app.get("/calendar/range", async (req, res) => {
    if (!(await ownerOnly(req, res))) return;
    const from = String(req.query.from || "");
    const to = String(req.query.to || "");
    if (!isDate(from) || !isDate(to) || to < from) return res.status(400).json({ ok: false, error: "Pick a date range." });

    const out = { ok: true, items: [], requests: [], closed: [], sources: {} };
    try {
      out.closed = await closedDays();

      // Square appointments
      if (squareConfigured()) {
        try {
          // Square takes at most 31 days per request, so a month is asked for in pieces.
          const list = [];
          for (let start = from; start <= to; start = addDays(start, 28)) {
            const end = addDays(start, 28) > addDays(to, 1) ? addDays(to, 1) : addDays(start, 28);
            list.push(...await bookingsBetween(chicagoMidnightIso(start), chicagoMidnightIso(end)));
          }
          for (const b of list) {
            const t = chicagoParts(b.start);
            out.items.push({
              source: "square", date: t.date, time: t.time, sort: t.sort,
              title: b.client || "Square booking", service: b.service || "", minutes: b.minutes || 0, note: b.note || ""
            });
          }
          out.sources.square = "ok";
        } catch (err) {
          out.sources.square = String(err.message).slice(0, 120);
        }
      } else {
        out.sources.square = "not connected";
      }

      // TFT jobs with a confirmed day
      const snap = await db.collection("jobs").where("schedStatus", "==", "confirmed").limit(500).get();
      const jobs = snap.docs.map((d) => ({ id: d.id, ...d.data() }))
        .filter((j) => isDate(j.scheduledDate) && j.scheduledDate >= from && j.scheduledDate <= to);
      const subNames = {};
      for (const uid of new Set(jobs.flatMap((j) => j.contractorIds || []))) {
        subNames[uid] = personName(await userDoc(uid));
      }
      for (const j of jobs) {
        out.items.push({
          source: "tft", id: j.id, date: j.scheduledDate,
          time: j.arrivalTime || winLabel(j.scheduledWindow), sort: arrivalSort(j.arrivalTime, j.scheduledWindow),
          title: j.clientName || "Client", service: j.serviceLabel || serviceLabel(j.serviceType),
          sub: (j.contractorIds || []).map((u) => subNames[u]).filter(Boolean).join(", "),
          status: j.workflowStatus || j.status || "", address: j.address || j.area || ""
        });
      }
      out.sources.tft = "ok";

      // Requests still waiting on someone
      const rs = await db.collection("bookingRequests").orderBy("createdAt", "desc").limit(150).get();
      const open = rs.docs.map((d) => ({ id: d.id, ...d.data() }))
        .filter((r) => r.requestKind === "scheduling_request" && OPEN_STATUSES.has(r.status || ""));
      const names = {};
      for (const uid of new Set(open.map((r) => r.clientUid).filter(Boolean))) {
        const u = await userDoc(uid);
        names[uid] = { name: personName(u), phone: personPhone(u), vip: Boolean(u && u.vip) };
      }
      const related = {};
      for (const id of new Set(open.map((r) => r.relatedJobId).filter(Boolean))) {
        const js = await db.collection("jobs").doc(id).get();
        if (js.exists) {
          const j = js.data();
          related[id] = { service: j.serviceLabel || serviceLabel(j.serviceType), date: j.scheduledDate || "", window: j.scheduledWindow || "", arrival: j.arrivalTime || "" };
        }
      }
      out.requests = open.map((r) => ({
        id: r.id,
        type: r.requestType || "new_booking",
        status: r.status || "new",
        client: (names[r.clientUid] && names[r.clientUid].name) || r.clientEmail || "Client",
        email: r.clientEmail || "",
        phone: (names[r.clientUid] && names[r.clientUid].phone) || "",
        vip: Boolean(r.vip || (names[r.clientUid] && names[r.clientUid].vip)),
        service: serviceLabel(r.serviceType),
        preferredDate: isDate(r.preferredDate) ? r.preferredDate : "",
        preferredWindow: r.preferredWindow || "",
        notes: r.notes || "",
        related: r.relatedJobId ? (related[r.relatedJobId] || null) : null,
        options: r.options || [],
        picked: r.picked || null,
        createdAt: millis(r.createdAt)
      }));

      out.items.sort((a, b) => (a.date + a.sort).localeCompare(b.date + b.sort));
      res.json(out);
    } catch (err) {
      console.error("[ivy] calendar range failed:", err);
      res.status(500).json({ ok: false, error: "Could not load the calendar." });
    }
  });

  /* ---------------- Answering a request ---------------- */

  app.post("/calendar/requests/:id", async (req, res) => {
    const who = await ownerOnly(req, res);
    if (!who) return;
    const body = req.body || {};
    const action = String(body.action || "");
    const note = String(body.note || "").trim().slice(0, 600);
    try {
      const ref = db.collection("bookingRequests").doc(req.params.id);
      const snap = await ref.get();
      if (!snap.exists) return res.status(404).json({ ok: false, error: "That request is gone." });
      const request = { id: snap.id, ...snap.data() };

      if (action === "confirm") {
        const slot = cleanSlot(body);
        if (!slot) return res.status(400).json({ ok: false, error: "Pick a date." });
        const jobId = await bookIt(request, slot, note);
        return res.json({ ok: true, jobId });
      }

      if (action === "offer") {
        const options = (Array.isArray(body.options) ? body.options : []).map(cleanSlot).filter(Boolean).slice(0, 3);
        if (!options.length) return res.status(400).json({ ok: false, error: "Add at least one time." });
        await ref.set({ status: "options_offered", options, offerNote: note, offeredAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp() }, { merge: true });
        const user = await userDoc(request.clientUid);
        const service = serviceLabel(request.serviceType);
        const list = options.map((o) => `<li>${esc(whenText(o))}</li>`).join("");
        await tellClient(request, user, `A few times for your ${service}`, [
          `Thank you for your request! Here are the times we can do:`,
          `<ul style="margin:0 0 14px 18px;padding:0;">${list}</ul>`,
          note ? esc(note) : "",
          `Open <strong>Scheduling Requests</strong> in your client portal and tap the one that works best, and you're all set.`
        ].filter(Boolean),
        `Here are the times we can do for your ${service}: ${options.map(whenText).join("; ")}.${note ? ` ${note}` : ""} Tap the one that works best under Scheduling Requests.`);
        return res.json({ ok: true });
      }

      if (action === "close") {
        await ref.set({ status: "handled", closeNote: note, handledAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp() }, { merge: true });
        if (note) {
          const user = await userDoc(request.clientUid);
          await tellClient(request, user, "About your scheduling request", [esc(note)], note);
        }
        return res.json({ ok: true });
      }

      res.status(400).json({ ok: false, error: "Unknown action." });
    } catch (err) {
      console.error("[ivy] calendar request failed:", err);
      res.status(500).json({ ok: false, error: String(err.message).slice(0, 160) });
    }
  });

  /* ---------------- Closed days ---------------- */

  app.post("/calendar/closed", async (req, res) => {
    if (!(await ownerOnly(req, res))) return;
    const date = String((req.body || {}).date || "");
    const closed = Boolean((req.body || {}).closed);
    if (!isDate(date)) return res.status(400).json({ ok: false, error: "Pick a date." });
    try {
      const list = new Set(await closedDays());
      if (closed) list.add(date); else list.delete(date);
      const sorted = [...list].sort();
      await CAL_DOC.set({ closedDates: sorted, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
      res.json({ ok: true, closed: sorted });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  /* ---------------- The client picks an offered time ---------------- */

  app.post("/calendar/pick", async (req, res) => {
    let user = null;
    try { user = await signedInUser(req); } catch { /* not signed in */ }
    if (!user) return res.status(401).json({ ok: false, error: "Please sign in again." });
    const id = String((req.body || {}).requestId || "");
    const index = Number((req.body || {}).index);
    try {
      const ref = db.collection("bookingRequests").doc(id);
      const snap = await ref.get();
      if (!snap.exists) return res.status(404).json({ ok: false, error: "That request is gone." });
      const request = { id: snap.id, ...snap.data() };
      if (request.clientUid !== user.uid) return res.status(403).json({ ok: false, error: "That isn't your request." });
      if (request.status !== "options_offered") return res.status(400).json({ ok: false, error: "That request has already been answered." });
      const slot = cleanSlot((request.options || [])[index]);
      if (!slot) return res.status(400).json({ ok: false, error: "Pick one of the times." });

      await ref.set({ picked: slot, pickedAt: FieldValue.serverTimestamp() }, { merge: true });
      await bookIt(request, slot, "");
      const u = await userDoc(user.uid);
      await notifyOwner(`Booked from the portal: ${personName(u) || user.email} picked ${whenText(slot)} for ${serviceLabel(request.serviceType)}.`);
      res.json({ ok: true, booked: slot });
    } catch (err) {
      console.error("[ivy] calendar pick failed:", err);
      res.status(500).json({ ok: false, error: "That didn't save. Please try again or message us." });
    }
  });
}
