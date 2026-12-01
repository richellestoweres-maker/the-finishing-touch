// === Ivy: the Payments tab ===
//
// What clients owe, what came in, and the finished jobs still waiting to be
// invoiced, with the same Send and Hold choices Richelle has by text at 4:30.
// Square stays the source of truth for invoices; nothing here moves money.
//
//   GET  /payments/overview        owner: recent Square invoices and jobs to invoice
//   POST /payments/jobs/:id        owner: send now, hold, or clear a hold

import { db, FieldValue } from "./store.js";
import { recentInvoices, squareConfigured } from "./square.js";
import { sendInvoices } from "./pipeline.js";

const FINISHED = ["submitted_for_review", "approved", "completion_package_sent", "payout_pending", "paid", "completed"];

function millis(v) {
  if (!v) return 0;
  if (typeof v.toMillis === "function") return v.toMillis();
  if (v._seconds) return v._seconds * 1000;
  const t = new Date(v).getTime();
  return Number.isFinite(t) ? t : 0;
}

/** Finished jobs Ivy runs that have no invoice yet, held ones included. */
async function jobsToInvoice() {
  const snap = await db.collection("jobs").where("ivyManaged", "==", true).limit(300).get();
  return snap.docs.map((d) => ({ id: d.id, ...d.data() }))
    .filter((j) => FINISHED.includes(j.status) || FINISHED.includes(j.workflowStatus))
    .filter((j) => !j.squareInvoiceId)
    .sort((a, b) => String(a.scheduledDate || "").localeCompare(String(b.scheduledDate || "")));
}

export function registerPayments(app, { signedInOwner, origins }) {
  app.use("/payments", (req, res, next) => {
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

  app.use("/payments", async (req, res, next) => {
    let who = null;
    try { who = await signedInOwner(req); } catch { /* not signed in */ }
    if (!who) return res.status(403).json({ ok: false, error: "Sign in to the dashboard as the owner first." });
    req.owner = who;
    next();
  });

  app.get("/payments/overview", async (req, res) => {
    const out = { ok: true, invoices: [], toInvoice: [], square: "ok" };
    try {
      if (squareConfigured()) {
        try { out.invoices = await recentInvoices(120); }
        catch (err) { out.square = String(err.message).slice(0, 160); }
      } else {
        out.square = "not connected";
      }
      out.toInvoice = (await jobsToInvoice()).map((j) => ({
        id: j.id,
        client: j.clientName || "",
        email: j.clientEmail || "",
        service: j.serviceLabel || j.serviceType || "",
        date: j.scheduledDate || "",
        price: Number(j.clientPrice) || 0,
        held: Boolean(j.invoiceHold),
        problem: !j.clientPrice ? "No client price on this job" : (!j.clientEmail ? "No client email on this job" : ""),
        finishedAt: millis(j.submittedForReviewAt) || millis(j.updatedAt)
      }));
      res.json(out);
    } catch (err) {
      console.error("[ivy] payments overview failed:", err);
      res.status(500).json({ ok: false, error: "Could not load payments." });
    }
  });

  app.post("/payments/jobs/:id", async (req, res) => {
    const action = String((req.body || {}).action || "");
    try {
      const ref = db.collection("jobs").doc(req.params.id);
      const snap = await ref.get();
      if (!snap.exists) return res.status(404).json({ ok: false, error: "That job is gone." });
      const job = { id: snap.id, ...snap.data() };
      if (job.squareInvoiceId) return res.json({ ok: true, result: "Already invoiced." });

      if (action === "hold") {
        await ref.set({ invoiceHold: true, invoiceHeldAt: FieldValue.serverTimestamp() }, { merge: true });
        return res.json({ ok: true, result: "Held." });
      }
      if (action === "unhold") {
        await ref.set({ invoiceHold: false, invoiceHeldAt: null }, { merge: true });
        return res.json({ ok: true, result: "Hold cleared. It goes out with the next 5 pm run." });
      }
      if (action === "send") {
        if (!job.clientPrice || !job.clientEmail) return res.status(400).json({ ok: false, error: "This job needs a client price and email first." });
        const result = await sendInvoices([job]);
        const fresh = (await ref.get()).data() || {};
        if (!fresh.squareInvoiceId) return res.status(500).json({ ok: false, error: result || "Square didn't take it." });
        await ref.set({ invoiceHold: false, invoiceSentBy: req.owner }, { merge: true });
        return res.json({ ok: true, result });
      }
      res.status(400).json({ ok: false, error: "Unknown action." });
    } catch (err) {
      console.error("[ivy] payments job action failed:", err);
      res.status(500).json({ ok: false, error: String(err.message).slice(0, 160) });
    }
  });
}
