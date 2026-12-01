// === Ivy: Richelle's message inbox ===
//
// The Messages tab on the admin dashboard. Every conversation Ivy keeps, texts
// and portal alike, one thread per person, with the drafts that are waiting on
// Richelle shown right inside the thread they belong to.
//
// Owner only. The browser proves who is signed in with Firebase, and only the
// owner emails may read or reply.
//
//   GET  /inbox/conversations            every thread, newest first
//   GET  /inbox/conversations/:key       one thread: messages and waiting drafts
//   POST /inbox/conversations/:key/reply Richelle writes back herself
//   POST /inbox/conversations/:key/read  mark the thread read
//   POST /inbox/drafts/:id               send (optionally edited) or bin a draft

import { db, FieldValue, appendMessage, resolveDraft, listOpenThreads, closeThread } from "./store.js";
import { sendSms, prettyPhone } from "./sms.js";

function millis(v) {
  if (!v) return 0;
  if (typeof v.toMillis === "function") return v.toMillis();
  if (v._seconds) return v._seconds * 1000;
  const t = new Date(v).getTime();
  return Number.isFinite(t) ? t : 0;
}

/** Her own working thread with Ivy is not a customer conversation. */
const HIDDEN_KEYS = new Set(["owner"]);

/** Who a conversation is with, from whatever Ivy has on file. */
async function whoIs(key, convo) {
  const out = { name: "", kind: "", email: convo.portalEmail || "", phone: key.startsWith("+") ? key : "" };
  if (out.phone) {
    const c = await db.collection("ivyContacts").doc(key).get();
    if (c.exists) {
      const d = c.data();
      out.name = d.name || "";
      out.kind = d.kind || "";
      out.email = out.email || d.email || "";
    }
  }
  if (!out.name && convo.portalUid) {
    const u = await db.collection("users").doc(convo.portalUid).get();
    if (u.exists) {
      const d = u.data();
      out.name = (d.profile && d.profile.fullName) || d.fullName || d.displayName || "";
      const role = String(d.role || "client").toLowerCase();
      out.kind = out.kind || (["contractor", "team_lead"].includes(role) ? "contractor" : "client");
      out.email = out.email || d.email || "";
    }
  }
  if (!out.kind && out.phone) out.kind = "unknown";
  return out;
}

async function pendingDraftsFor(key) {
  const q = await db.collection("ivyDrafts").where("status", "==", "pending").limit(50).get();
  return q.docs
    .map((d) => ({ id: d.id, ...d.data() }))
    .filter((d) => !key || d.conversationKey === key)
    .sort((a, b) => millis(a.createdAt) - millis(b.createdAt));
}

/** Reply the way they last reached us: text for a phone thread, portal otherwise. */
function channelFor(key, convo, lastInChannel) {
  if (!key.startsWith("+")) return "portal";
  if (lastInChannel === "portal") return "portal";
  return "sms";
}

export function registerInbox(app, { signedInOwner, sendDraft, origins }) {
  app.use("/inbox", (req, res, next) => {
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

  app.use("/inbox", async (req, res, next) => {
    let who = null;
    try { who = await signedInOwner(req); } catch { /* not signed in */ }
    if (!who) return res.status(403).json({ ok: false, error: "Sign in to the dashboard as the owner first." });
    req.owner = who;
    next();
  });

  /* ---------------- The list ---------------- */

  app.get("/inbox/conversations", async (req, res) => {
    try {
      const [snap, drafts] = await Promise.all([
        db.collection("conversations").orderBy("lastMessageAt", "desc").limit(80).get(),
        pendingDraftsFor("")
      ]);
      const waiting = {};
      for (const d of drafts) if (d.conversationKey) waiting[d.conversationKey] = (waiting[d.conversationKey] || 0) + 1;

      const docs = snap.docs.filter((d) => !HIDDEN_KEYS.has(d.id));
      const list = await Promise.all(docs.map(async (d) => {
        const c = d.data();
        const person = await whoIs(d.id, c);
        let preview = c.lastBody || "";
        if (!preview) {
          const last = await d.ref.collection("messages").orderBy("at", "desc").limit(1).get();
          if (!last.empty) preview = String(last.docs[0].data().body || "").slice(0, 160);
        }
        const lastAt = millis(c.lastMessageAt);
        return {
          key: d.id,
          name: person.name || (person.phone ? prettyPhone(person.phone) : person.email) || "Unknown",
          kind: person.kind || "",
          phone: person.phone ? prettyPhone(person.phone) : "",
          email: person.email,
          preview,
          lastAt,
          lastDirection: c.lastDirection || "",
          lastChannel: c.lastChannel || "",
          unread: c.lastDirection === "in" && lastAt > millis(c.ownerReadAt),
          waiting: waiting[d.id] || 0
        };
      }));
      res.json({ ok: true, conversations: list });
    } catch (err) {
      console.error("[ivy] inbox list failed:", err);
      res.status(500).json({ ok: false, error: "Could not load conversations." });
    }
  });

  /* ---------------- One thread ---------------- */

  app.get("/inbox/conversations/:key", async (req, res) => {
    const key = req.params.key;
    try {
      const ref = db.collection("conversations").doc(key);
      const snap = await ref.get();
      if (!snap.exists) return res.status(404).json({ ok: false, error: "That conversation is gone." });
      const c = snap.data();
      const [person, msgs, drafts] = await Promise.all([
        whoIs(key, c),
        ref.collection("messages").orderBy("at", "desc").limit(120).get(),
        pendingDraftsFor(key)
      ]);
      const messages = msgs.docs.map((m) => m.data()).reverse().filter((m) => m.body).map((m) => ({
        from: m.direction === "in" ? "them" : (m.meta && m.meta.byRichelle ? "richelle" : "ivy"),
        body: m.body,
        english: m.language && m.language !== "en" ? (m.englishText || "") : "",
        channel: m.channel || "sms",
        holding: Boolean(m.meta && m.meta.holding),
        at: millis(m.at)
      }));
      const lastIn = [...messages].reverse().find((m) => m.from === "them");
      res.json({
        ok: true,
        person: {
          name: person.name || (person.phone ? prettyPhone(person.phone) : person.email) || "Unknown",
          kind: person.kind || "",
          phone: person.phone ? prettyPhone(person.phone) : "",
          email: person.email
        },
        replyChannel: channelFor(key, c, lastIn && lastIn.channel),
        messages,
        drafts: drafts.map((d) => ({
          id: d.id,
          body: d.body || "",
          english: d.bodyEnglish || "",
          language: d.language || "en",
          reason: d.reason || "",
          note: d.noteForRichelle || "",
          channel: d.channel || "sms",
          at: millis(d.createdAt)
        }))
      });
    } catch (err) {
      console.error("[ivy] inbox thread failed:", err);
      res.status(500).json({ ok: false, error: "Could not load that conversation." });
    }
  });

  app.post("/inbox/conversations/:key/read", async (req, res) => {
    try {
      await db.collection("conversations").doc(req.params.key)
        .set({ ownerReadAt: FieldValue.serverTimestamp() }, { merge: true });
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  /* ---------------- Richelle replies herself ---------------- */

  app.post("/inbox/conversations/:key/reply", async (req, res) => {
    const key = req.params.key;
    const text = String((req.body || {}).text || "").trim().slice(0, 1600);
    if (!text) return res.status(400).json({ ok: false, error: "Type a message first." });
    try {
      const ref = db.collection("conversations").doc(key);
      const snap = await ref.get();
      if (!snap.exists) return res.status(404).json({ ok: false, error: "That conversation is gone." });
      const recent = await ref.collection("messages").orderBy("at", "desc").limit(30).get();
      const lastIn = recent.docs.map((m) => m.data()).find((m) => m.direction === "in");
      const channel = channelFor(key, snap.data(), lastIn && lastIn.channel);

      if (channel === "sms") await sendSms(key, text);
      await appendMessage(key, {
        direction: "out", channel, body: text, from: req.owner, meta: { byRichelle: true }
      });
      await ref.set({ ownerReadAt: FieldValue.serverTimestamp() }, { merge: true });

      // She has answered, so anything Ivy was holding open for her is done.
      const open = await listOpenThreads(key);
      for (const t of open) if (t.waitingOn === "richelle") await closeThread(t.id);

      res.json({ ok: true, channel });
    } catch (err) {
      console.error("[ivy] inbox reply failed:", err);
      res.status(500).json({ ok: false, error: `That didn't send: ${String(err.message).slice(0, 160)}` });
    }
  });

  /* ---------------- Ivy's drafts ---------------- */

  app.post("/inbox/drafts/:id", async (req, res) => {
    const action = String((req.body || {}).action || "");
    const edited = String((req.body || {}).text || "").trim().slice(0, 1600);
    try {
      const ref = db.collection("ivyDrafts").doc(req.params.id);
      const snap = await ref.get();
      if (!snap.exists) return res.status(404).json({ ok: false, error: "That draft is gone." });
      const draft = { id: snap.id, ...snap.data() };
      if (draft.status !== "pending") return res.json({ ok: true, result: "Already handled." });

      if (action === "bin") {
        await resolveDraft(draft.id, "binned", { by: req.owner });
        return res.json({ ok: true, result: "Binned." });
      }
      if (action !== "send") return res.status(400).json({ ok: false, error: "Unknown action." });

      // If she changed the wording, her words go out exactly as written.
      if (edited && edited !== (draft.bodyEnglish || draft.body)) {
        await ref.set({ body: edited, bodyEnglish: "", language: "en", editedBy: req.owner }, { merge: true });
        draft.body = edited;
        draft.bodyEnglish = "";
        draft.language = "en";
      }
      const result = await sendDraft(draft);
      if (draft.conversationKey) {
        await db.collection("conversations").doc(draft.conversationKey)
          .set({ ownerReadAt: FieldValue.serverTimestamp() }, { merge: true });
      }
      res.json({ ok: true, result });
    } catch (err) {
      console.error("[ivy] inbox draft failed:", err);
      res.status(500).json({ ok: false, error: String(err.message).slice(0, 160) });
    }
  });
}
