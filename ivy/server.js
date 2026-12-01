// === Ivy ===
//
// The Finishing Touch's admin assistant. She lives on Cloud Run, receives
// texts from Twilio, answers the routine ones herself, and sends anything
// about money or scheduling to Richelle for approval first.
//
// Endpoints:
//   GET  /health            is she up
//   GET  /selftest          are her three connections working (no secrets shown)
//   POST /sms/inbound       Twilio posts incoming texts here
//   POST /tasks/drain-queue delivers the job notifications the crew has been
//                           generating all along, which nothing has ever sent
//   POST /beside/inbound    Zapier posts each Beside call, lead, voicemail or
//                           message here; Ivy reads it and files it
//   POST /tasks/morning-brief  Cloud Scheduler calls this each weekday morning.
//                           Ivy checks everything and texts Richelle what
//                           needs her today (needs TASK_KEY)
//   POST /briefing/run      the dashboard's Refresh button (needs a signed in
//                           owner account)
//   POST /tasks/pipeline    Cloud Scheduler, every 10 minutes: Ivy moves every
//                           job along, intake to quote to booking to invoice
//                           (needs TASK_KEY). See pipeline.js.
//   /quote/*, /pipeline/*   the client's quote page and the sub's schedule
//                           buttons, plus a poke the website sends
//   /calendar/*             the dashboard's Calendar tab and answers to client
//                           scheduling requests (owner), plus the client's
//                           pick of an offered time (signed in client)
//   /payments/*             the dashboard's Payments tab: Square invoices, and
//                           finished jobs to send, hold or release (owner)
//   /inbox/*                the dashboard's Messages tab: every conversation,
//                           Richelle's own replies and Ivy's waiting drafts
//                           (needs a signed in owner account)
//   /portal/*               the client dashboard: profile, messages with Ivy,
//                           invoices and scheduling request alerts (needs the
//                           client's own Firebase sign in)
//   GET  /google/connect    one time: connect the business Gmail and Calendar,
//                           read only (needs ?key=TASK_KEY)
//
// Environment she expects:
//   ANTHROPIC_API_KEY       from Secret Manager: ivy-anthropic-api-key
//   TWILIO_AUTH_TOKEN       from Secret Manager: ivy-twilio-auth-token
//   TWILIO_ACCOUNT_SID      plain value, it is an identifier not a secret
//   TWILIO_FROM_NUMBER      the number Ivy texts from, E.164
//   OWNER_PHONE             Richelle's mobile, E.164, where approvals go
//   ANTHROPIC_MODEL         optional, defaults below
//   PUBLIC_URL              optional, this service's own https URL
//   TASK_KEY                optional shared secret for /tasks/* endpoints
//   BESIDE_KEY              from Secret Manager: ivy-beside-key. Zapier sends it
//                           in an X-Ivy-Key header. Without it /beside is closed.
//   GOOGLE_CLIENT_ID        plain value, for the read only Gmail and Calendar link
//   GOOGLE_CLIENT_SECRET    from Secret Manager: ivy-google-client-secret
//   SQUARE_ACCESS_TOKEN     from Secret Manager: ivy-square-token, read only use
//   OWNER_EMAILS            optional, who may press Refresh on the dashboard

import express from "express";
import crypto from "node:crypto";
import {
  getKnowledge, identify, rememberContact, appendMessage, recentMessages,
  createDraft, listPendingDrafts, resolveDraft,
  queuedMessages, markQueuedMessage, firestoreCheck,
  appendLearning, listLearnings, removeLearning,
  listContacts, removeContact, findContactsByName, setKnowledgeValue,
  openThread, listOpenThreads, closeThread, identify as identifyContact,
  claimBesideEvent, saveBesideEvent
} from "./store.js";
import { decide, compose, speak, anthropicCheck, readCall } from "./brain.js";
import { runBriefing } from "./briefing.js";
import { consentUrl, finishConnect, googleConfigured, googleCheck } from "./google.js";
import { squareCheck } from "./square.js";
import { registerPortal, signedInUser } from "./portal.js";
import { registerInbox } from "./inbox.js";
import { registerCalendar } from "./calendar.js";
import { registerPayments } from "./payments.js";
import { registerPipeline, handleMarkupCommand, handleInvoiceCommand } from "./pipeline.js";
import { db, FieldValue } from "./store.js";
import {
  greetingTwiml, thanksTwiml, emptyTwiml,
  sayAndGatherTwiml, sayAndHangupTwiml, SPEECH_HINTS, ttsVoice
} from "./voice.js";
import {
  sendSms, verifyTwilioSignature, normalizePhone, prettyPhone, twilioCheck, ownNumber
} from "./sms.js";

const app = express();
app.use(express.urlencoded({ extended: false })); // Twilio posts form-encoded
app.use(express.json());

const OWNER_PHONE = normalizePhone(process.env.OWNER_PHONE || "");
const TASK_KEY = process.env.TASK_KEY || "";
const BESIDE_KEY = process.env.BESIDE_KEY || "";
// The business's own numbers: the public line, the Beside line and Ivy's line.
// Used to tell which end of a Beside call or text is the client.
const OUR_NUMBERS = new Set(
  (process.env.OUR_NUMBERS || "+12816203963,+12817176268")
    .split(",").map((n) => normalizePhone(n)).filter(Boolean)
);
if (ownNumber()) OUR_NUMBERS.add(normalizePhone(ownNumber()));

const OPT_OUT = new Set(["STOP", "STOPALL", "UNSUBSCRIBE", "CANCEL", "END", "QUIT", "START", "UNSTOP", "HELP", "INFO"]);

/** Turn a language code into something readable in a text to Richelle. */
function languageName(code) {
  const names = { en: "English", es: "Spanish" };
  return names[String(code || "").toLowerCase()] || code || "another language";
}

/** Twilio wants XML back. An empty response means "I have nothing to say myself". */
function noReply(res) {
  res.set("Content-Type", "text/xml");
  res.send("<?xml version=\"1.0\" encoding=\"UTF-8\"?><Response></Response>");
}

/**
 * Tell Richelle something. Used for approvals and, just as importantly, for
 * failures: if Ivy breaks, she says so instead of going quiet.
 */
async function notifyOwner(text) {
  if (!OWNER_PHONE) { console.error("[ivy] OWNER_PHONE not set, cannot notify:", text); return; }
  try {
    await sendSms(OWNER_PHONE, text);
  } catch (err) {
    console.error("[ivy] could not reach the owner:", err.message);
  }
}

/* ==================================================================
   Health and self test
   ================================================================== */

app.get("/health", (_req, res) => res.json({ ok: true, service: "ivy" }));

app.get("/selftest", async (_req, res) => {
  const [store, brain, sms, google, square] = await Promise.all([
    firestoreCheck(), anthropicCheck(), twilioCheck(), googleCheck(), squareCheck()
  ]);
  const ok = store.ok && brain.ok && sms.ok;
  res.status(ok ? 200 : 503).json({
    ok,
    firestore: store,
    anthropic: brain,
    twilio: sms,
    // Reported but not counted in "ok": the briefing still runs without them.
    google,
    square,
    ownerPhoneSet: Boolean(OWNER_PHONE),
    besideKeySet: Boolean(BESIDE_KEY)
  });
});

/* ==================================================================
   Richelle's approval replies

   She replies Y to send, N to bin. That is the whole vocabulary, because
   typing on a phone between jobs should cost one keystroke.

   The only time she has to say more is when two drafts are waiting at
   once, since a bare Y would then be ambiguous and guessing wrong means
   the wrong message reaches a client. In that case Ivy numbers them and
   she replies Y1 or N2.
   ================================================================== */

function draftLine(draft, n) {
  const who = draft.toName || prettyPhone(draft.toPhone);
  // Richelle reads English. If the draft sends in Spanish, show her the English.
  const shown = draft.bodyEnglish || draft.body || "";
  const tag = draft.language && draft.language !== "en" ? ` [sends in ${draft.language}]` : "";
  return `${n}. ${who}${tag}: "${String(shown).slice(0, 90)}"`;
}

async function sendDraft(draft) {
  // A portal draft is answered in the portal, never by text.
  if (draft.channel === "portal") {
    try {
      await appendMessage(draft.conversationKey, {
        direction: "out", channel: "portal", body: draft.body,
        language: draft.language || "en", englishText: draft.bodyEnglish || "",
        meta: { approvedDraft: draft.id }
      });
      await resolveDraft(draft.id, "sent");
      return `Posted in ${draft.toName || "the client"}'s portal.`;
    } catch (err) {
      await resolveDraft(draft.id, "failed", { error: err.message });
      return `That didn't post: ${err.message}`;
    }
  }
  try {
    await sendSms(draft.toPhone, draft.body);
    await resolveDraft(draft.id, "sent");
    if (draft.conversationKey) {
      await appendMessage(draft.conversationKey, {
        direction: "out", channel: "sms", body: draft.body,
        meta: { approvedDraft: draft.id }
      });
    }
    return `Sent to ${draft.toName || prettyPhone(draft.toPhone)}.`;
  } catch (err) {
    await resolveDraft(draft.id, "failed", { error: err.message });
    return `That didn't send: ${err.message}`;
  }
}

const OWNER_KEY = "owner";

/**
 * Let Richelle see the client side from her own phone.
 *
 * Once her number is the owner number, every text she sends lands in her
 * working thread with Ivy, which is right but means she can no longer watch
 * what a stranger would actually receive. Rather than make her borrow a second
 * phone to check her own business, she can prefix a message with TEST and Ivy
 * runs it exactly as if it had arrived cold, then shows her the result.
 *
 * Nothing is sent to anyone, nothing is stored, no draft is queued. It is a
 * dry run and it says so.
 *
 *   test do you clean airbnbs
 *   test client can you come back thursday
 *   test crew what's the door code for the kemah job
 */
async function handleTestCommand(text) {
  const m = text.match(/^\s*test\b[:\s]*(?:(crew|contractor|client|prospect|new)\b[:\s]+)?([\s\S]*)$/i);
  if (!m) return null;

  const roleWord = (m[1] || "").toLowerCase();
  const pretend = (m[2] || "").trim();
  if (!pretend) return "Give me something to test, such as: test do you clean airbnbs";

  const person =
    roleWord === "crew" || roleWord === "contractor"
      ? { kind: "contractor", name: "Maggie", key: "test" }
      : roleWord === "client"
        ? { kind: "client", name: "", key: "test" }
        : { kind: "unknown", name: "", key: "test" };

  const label =
    person.kind === "contractor" ? "one of the crew"
      : person.kind === "client" ? "an existing client"
        : "someone new";

  const knowledge = await getKnowledge();
  const outcome = await decide({ knowledge, person, history: [], incoming: pretend });

  const body = outcome.message_english || outcome.message || "(nothing)";
  const langNote = outcome.language && outcome.language !== "en"
    ? ` (she'd write it in ${languageName(outcome.language)})`
    : "";

  if (outcome.mode === "send") {
    return `TEST, as ${label}. Nothing was sent.\n\nShe'd reply${langNote}:\n"${body}"`;
  }
  return `TEST, as ${label}. Nothing was sent.\n\n` +
    `She'd hold them with: "${outcome.holding_reply_english || outcome.holding_reply}"\n` +
    `Then ask you to approve${langNote}:\n"${body}"\n` +
    `Why: ${outcome.reason || "not sure"}`;
}

/**
 * Explicit ways for Richelle to manage what Ivy has learned.
 *
 * She can also just correct Ivy in plain language and Ivy will save it
 * herself. These are for when she wants to be certain, or wants to see or
 * undo what is in there.
 *
 *   remember we never quote commercial without Maggie pricing it first
 *   what have you learned
 *   forget 3
 */
async function handleLearningCommand(text) {
  const remember = text.match(/^\s*(?:remember|learn)\b[:\s]+([\s\S]+)$/i);
  if (remember) {
    const fact = remember[1].trim();
    if (!fact) return "Tell me what to remember, such as: remember we don't take Venmo anymore";
    const saved = await appendLearning(fact);
    return saved ? `Saved. I'll remember: "${saved.text}"` : "That didn't save, try again.";
  }

  if (/^\s*(what have you learned|what did you learn|what do you know|list learned|learned)\s*\??\s*$/i.test(text)) {
    const all = await listLearnings();
    if (!all.length) return "Nothing yet. Tell me something and I'll keep it, or say: remember <thing>";
    return `${all.length} thing${all.length === 1 ? "" : "s"} you've taught me:\n` +
      all.map((e, i) => `${i + 1}. ${e.text}`).join("\n") +
      `\nSay "forget 2" to drop one.`;
  }

  // A bare number means one of the numbered lessons. A name or a phone means a
  // person, and that is handled by the contact commands instead.
  if (/^\s*(what'?s open|whats open|open threads|what are you waiting on|in flight)\s*\??\s*$/i.test(text)) {
    const open = await listOpenThreads();
    if (!open.length) return "Nothing open.";
    const waitingOn = { richelle: "you", crew: "the crew", client: "them" };
    return `${open.length} open:\n` + open.map((t, i) =>
      `${i + 1}. ${t.personName || prettyPhone(t.personPhone)}: ${t.summary} (waiting on ${waitingOn[t.waitingOn] || "?"})`
    ).join("\n") + `\nSay "done 1" when one is finished.`;
  }

  const doneMatch = text.match(/^\s*done\s+(\d{1,2})\s*$/i);
  if (doneMatch) {
    const open = await listOpenThreads();
    const t = open[Number(doneMatch[1]) - 1];
    if (!t) return `There's no number ${doneMatch[1]}. Say "what's open" to see the list.`;
    await closeThread(t.id);
    return `Closed: ${t.summary}`;
  }

  // Auditioning voices. Nobody writing this can hear them, so she changes it and
  // rings the number to judge for herself.
  //
  // Matched loosely on purpose. The first version demanded "voice <exact id>"
  // and Richelle quite reasonably typed "change your voice to ..." and got
  // nothing back. A command nobody can remember the shape of is a broken
  // command, so a recognisable voice id anywhere in the message is enough,
  // even on its own, which is what you naturally type after reading the list.
  const VOICE_ID = /\b((?:Polly|Google|Amazon|ElevenLabs)\.[\w-]+(?:\.[\w-]+)*)\b/i;
  const mentionsVoice = /\bvoices?\b|\bsound(s|ed)? like\b|\baccent\b/i.test(text);
  const idInText = text.match(VOICE_ID);
  const isBareId = idInText && text.trim() === idInText[1];

  if (idInText && (mentionsVoice || isBareId)) {
    await setKnowledgeValue("voice_tts", idInText[1]);
    return `Voice set to ${idInText[1]}. Give the number a ring and see what you think. ` +
      `Say "voices" if you want the list again.`;
  }

  if (mentionsVoice && !idInText) {
    const k = await getKnowledge();
    return `Right now she's ${k.voice_tts || "Polly.Joanna-Generative"}.\n` +
      `Send me any one of these on its own, then call:\n` +
      `Polly.Joanna-Generative\n` +
      `Polly.Danielle-Generative\n` +
      `Polly.Ruth-Generative\n` +
      `Polly.Matthew-Generative\n` +
      `Google.en-US-Chirp3-HD-Aoede\n` +
      `Google.en-US-Chirp3-HD-Leda\n` +
      `Google.en-US-Chirp3-HD-Kore`;
  }

  // Testing leaves drafts stacked up, and there is no sense making her bin
  // them one at a time.
  if (/^\s*(clear|bin all|clear all|clear drafts|bin the drafts)\s*$/i.test(text)) {
    const waiting = await listPendingDrafts(50);
    if (!waiting.length) return "Nothing waiting on you.";
    for (const dft of waiting) await resolveDraft(dft.id, "rejected");
    return `Binned ${waiting.length}. Nothing went to anyone.`;
  }

  const forget = text.match(/^\s*forget\s+(\d{1,2})\s*$/i);
  if (forget) {
    const gone = await removeLearning(Number(forget[1]));
    return gone ? `Dropped it: "${gone.text}"` : `There's no number ${forget[1]}. Say "what have you learned" to see the list.`;
  }

  return null;
}

/**
 * Teach Ivy who someone is, by text.
 *
 * These details stay out of the repo on purpose. The repo is public, and a
 * subcontractor's mobile number and personal email are not Richelle's to
 * publish. They go straight into the private contact store instead, which is
 * the first thing identify() checks, so the next text from that number is
 * recognised rather than treated as a stranger and sent the intake form.
 *
 *   crew Maggie 281-967-2543 fastcleaninghouston@gmail.com birthday July 15
 *   client Robert M 555-123-4567
 *   who do you know
 */
async function handleContactCommand(text) {
  // Taking someone off the books. "remove" always means a person, and
  // "forget <a name>" is allowed too, since a bare number there already means
  // one of the numbered lessons and a name can only mean a person.
  const drop = text.match(/^\s*(?:remove|delete|drop|forget)\s+([\s\S]+)$/i);
  if (drop && !/^\d{1,2}$/.test(drop[1].trim())) {
    const target = drop[1].trim();
    const asPhone = normalizePhone(target);

    if (asPhone) {
      const gone = await removeContact(asPhone);
      return gone
        ? `Removed ${gone.name || prettyPhone(asPhone)}. That number is a stranger to me again.`
        : `I don't have ${prettyPhone(asPhone)} on file.`;
    }

    const matches = await findContactsByName(target);
    if (!matches.length) return `I don't have anyone called ${target}. Say "who do you know" to see the list.`;
    if (matches.length > 1) {
      return `I have ${matches.length} matching ${target}:\n` +
        matches.map((c) => `${c.name} ${prettyPhone(c.phone || c.key)}`).join("\n") +
        `\nRemove by number, such as: remove ${prettyPhone(matches[0].phone || matches[0].key)}`;
    }
    const gone = await removeContact(matches[0].phone || matches[0].key);
    return gone
      ? `Removed ${gone.name}. That number is a stranger to me again.`
      : `Couldn't remove ${target}, try again.`;
  }

  const m = text.match(/^\s*(crew|contractor|sub|client)\b[:\s]+([\s\S]+)$/i);

  if (!m) {
    if (/^\s*(who do you know|contacts|list contacts)\s*\??\s*$/i.test(text)) {
      const all = await listContacts();
      if (!all.length) return "Nobody yet. Add someone with: crew Maggie 281-967-2543";
      return `${all.length} on file:\n` + all.map((c) =>
        `${c.name}${c.kind === "contractor" ? " (crew)" : ""} ${prettyPhone(c.phone || c.key)}${c.email ? " " + c.email : ""}`
      ).join("\n");
    }
    return null;
  }

  const word = m[1].toLowerCase();
  const kind = word === "client" ? "client" : "contractor";
  let rest = m[2].trim();

  const email = (rest.match(/[\w.+-]+@[\w-]+\.[\w.]+/) || [])[0] || "";
  if (email) rest = rest.replace(email, " ");

  const bday = rest.match(/\bbirthday\b[:\s]*([A-Za-z]+\s*\d{1,2}|\d{1,2}[\/-]\d{1,2})/i);
  const birthday = bday ? bday[1].trim() : "";
  if (bday) rest = rest.replace(bday[0], " ");

  // The leading bracket has to be part of the match, or "(281) 967-2543"
  // leaves a stray "(" behind and the name comes out as "Maggie Gonzalez (".
  const phoneRaw = (rest.match(/\+?\(?\d[\d\s().-]{8,}\d\)?/) || [])[0] || "";
  if (phoneRaw) rest = rest.replace(phoneRaw, " ");
  const phone = normalizePhone(phoneRaw);

  const name = rest
    .replace(/\s+/g, " ")
    // Note the period is not stripped from the end: "Maggie G." is an initial,
    // not stray punctuation.
    .replace(/^[\s,.:;()-]+|[\s,:;()-]+$/g, "")
    .trim();

  if (!phone) return `I need a phone number to file someone under. Try: ${word} ${name || "Maggie"} 281-967-2543`;
  if (!name) return "I need a name too, such as: crew Maggie 281-967-2543";

  const patch = { kind, name };
  if (email) patch.email = email;
  if (birthday) patch.birthday = birthday;

  await rememberContact(phone, patch);

  const bits = [prettyPhone(phone)];
  if (email) bits.push(email);
  if (birthday) bits.push(`birthday ${birthday}`);
  return `Got it. ${name}${kind === "contractor" ? ", crew" : ", client"}: ${bits.join(", ")}.\n` +
    `I'll know it's ${name.split(" ")[0]} when they text.`;
}

/**
 * Richelle sending a message through Ivy, rather than replying to one.
 *
 * This is the missing leg of the chain. A client asks for Thursday, Richelle
 * needs to ask Maggie, Maggie answers, the client gets a time, the crew gets
 * told the time. Until now Ivy could only ever answer people who texted her
 * first, so every one of those hops had to be done by hand.
 *
 *   ask maggie if someone can come back to the danforth house thursday
 *   tell maggie the kemah job moved to 9am
 *
 * It goes out as a draft like anything else, so nothing reaches anyone
 * without a Y.
 */
async function handleRelayCommand(text) {
  const m = text.match(/^\s*(?:ask|tell|text|message|let)\s+([A-Za-z][\w'.-]*)\s+(?:know\s+)?([\s\S]+)$/i);
  if (!m) return null;

  const who = m[1].trim();
  const what = m[2].trim();
  if (!what) return `What should I say to ${who}?`;

  const matches = await findContactsByName(who);
  if (!matches.length) {
    return `I don't have anyone called ${who}. Add them with: crew ${who} 281-555-1234`;
  }
  if (matches.length > 1) {
    return `I have ${matches.length} matching ${who}:\n` +
      matches.map((c) => `${c.name} ${prettyPhone(c.phone || c.key)}`).join("\n") +
      `\nSay which number and I'll write it.`;
  }

  const contact = matches[0];
  const toPhone = contact.phone || contact.key;
  const knowledge = await getKnowledge();

  const drafted = await compose({
    knowledge,
    person: { kind: contact.kind || "contractor", name: contact.name, key: normalizePhone(toPhone) },
    instruction: what
  });

  if (!drafted.message) return `I couldn't write that one. Say it again?`;

  await createDraft({
    toPhone,
    toName: contact.name || "",
    body: drafted.message,
    reason: `you asked me to message ${contact.name}`,
    conversationKey: normalizePhone(toPhone),
    incoming: "",
    language: drafted.language,
    bodyEnglish: drafted.message_english || "",
    noteForRichelle: drafted.note_for_richelle || ""
  });

  const waiting = await listPendingDrafts();
  const position = waiting.findIndex((d) => d.toPhone === normalizePhone(toPhone)) + 1;
  const how = waiting.length <= 1
    ? "Y to send, N to bin."
    : `Y${position || waiting.length} to send, N${position || waiting.length} to bin.`;

  return `To ${contact.name}:\n"${drafted.message}"\n` +
    (drafted.note_for_richelle ? `Ivy says: ${drafted.note_for_richelle}\n` : "") +
    how;
}

async function handleOwnerCommand(body) {
  const text = String(body || "").trim();

  // "brief" by text gets a fresh briefing on the spot.
  if (/^\s*(brief|briefing|morning brief|my brief|what do i need to do( today)?|what'?s on my plate( today)?)\s*[?.!]*\s*$/i.test(text)) {
    try {
      const { sms } = await runBriefing({ trigger: "text" });
      return sms;
    } catch (err) {
      console.error("[ivy] briefing on request failed:", err);
      return `I couldn't build the briefing just now: ${String(err.message).slice(0, 160)}`;
    }
  }

  // Dry run first, so a test never gets mistaken for a real instruction.
  const test = await handleTestCommand(text);
  if (test) return test;

  const learning = await handleLearningCommand(text);
  if (learning) return learning;

  const contact = await handleContactCommand(text);
  if (contact) return contact;

  const relay = await handleRelayCommand(text);
  if (relay) return relay;

  // The job pipeline: her markup on a sub's quote ("25", "Q2 20", "SKIP"),
  // and GO / HOLD on the 4:30 invoice list.
  try {
    const markup = await handleMarkupCommand(text, notifyOwner);
    if (markup) return markup;
    const invoices = await handleInvoiceCommand(text);
    if (invoices) return invoices;
  } catch (err) {
    console.error("[ivy] pipeline command failed:", err);
    return `That didn't go through: ${String(err.message).slice(0, 160)}`;
  }

  const m = text.match(/^\s*(y|yes|ok|send|n|no|nope)\s*(\d{1,2})?\s*$/i);

  // Anything that is not a bare approval is Richelle talking to Ivy. This is
  // their working thread, so Ivy answers it properly instead of reciting a list.
  if (!m) {
    const [knowledge, history, waiting] = await Promise.all([
      getKnowledge(),
      recentMessages(OWNER_KEY, 30),
      listPendingDrafts()
    ]);

    await appendMessage(OWNER_KEY, { direction: "in", channel: "sms", body: text });

    const outcome = await decide({
      knowledge,
      person: { kind: "owner", name: "Richelle" },
      history,
      incoming: text,
      ownerContext: { pendingDrafts: waiting }
    });

    let reply = outcome.message ||
      (waiting.length
        ? `${waiting.length} waiting.\n` + waiting.map((d, i) => draftLine(d, i + 1)).join("\n")
        : "Nothing waiting on you right now.");

    // She corrected Ivy in plain language, so write it down before it scrolls away.
    if (outcome.learn) {
      try {
        await appendLearning(outcome.learn);
      } catch (err) {
        console.error("[ivy] could not save a learning:", err.message);
        reply += "\n(I couldn't save that one, tell me again in a moment.)";
      }
    }

    await appendMessage(OWNER_KEY, { direction: "out", channel: "sms", body: reply });
    return reply;
  }

  const approve = /^(y|yes|ok|send)$/i.test(m[1]);
  const position = m[2] ? Number(m[2]) : null;
  const waiting = await listPendingDrafts();

  if (!waiting.length) return "Nothing is waiting on you right now.";

  let draft;
  if (position) {
    draft = waiting[position - 1];
    if (!draft) {
      return `There's no number ${position}. ${waiting.length} waiting:\n` +
        waiting.map((d, i) => draftLine(d, i + 1)).join("\n");
    }
  } else if (waiting.length === 1) {
    draft = waiting[0];
  } else {
    // Ambiguous, and sending the wrong thing to a client is worse than one extra text.
    return `${waiting.length} drafts are waiting, so I need to know which one.\n` +
      waiting.map((d, i) => draftLine(d, i + 1)).join("\n") +
      `\nReply ${approve ? "Y1, Y2" : "N1, N2"} and so on.`;
  }

  if (!approve) {
    await resolveDraft(draft.id, "rejected");
    return `Binned it. Nothing went to ${draft.toName || prettyPhone(draft.toPhone)}.`;
  }
  return await sendDraft(draft);
}

/* ==================================================================
   Incoming texts
   ================================================================== */

app.post("/sms/inbound", async (req, res) => {
  if (!verifyTwilioSignature(req)) {
    console.warn("[ivy] rejected a request that was not signed by Twilio");
    return res.status(403).send("bad signature");
  }

  const from = normalizePhone(req.body.From);
  const body = String(req.body.Body || "").trim();
  if (!from || !body) return noReply(res);

  // Carriers require opt-out keywords to be handled by Twilio itself.
  // Ivy stays out of the way rather than replying over the top of it.
  if (OPT_OUT.has(body.toUpperCase())) return noReply(res);

  // A message from our own number is either a loop or a spoof. Either way Ivy
  // has nothing to say to herself.
  if (from && from === ownNumber()) {
    console.warn("[ivy] dropped a message that came from Ivy's own number");
    return noReply(res);
  }

  try {
    // Richelle texting in is her own thread with Ivy: approvals, and anything else
    // she wants to ask. It is never treated as a client conversation.
    if (OWNER_PHONE && from === OWNER_PHONE) {
      const reply = await handleOwnerCommand(body);
      await sendSms(OWNER_PHONE, reply);
      return noReply(res);
    }

    const person = await identify(from);
    const key = person.key || from;

    const [knowledge, history, openThreads] = await Promise.all([
      getKnowledge(),
      recentMessages(key, 16),
      listOpenThreads(key)
    ]);

    const outcome = await decide({
      knowledge,
      person,
      history,
      incoming: body,
      openThreads
    });

    const lang = outcome.language || "en";
    const foreign = lang !== "en";

    // Stored after deciding, because that is when we learn what language it was
    // in and what it says in English.
    await appendMessage(key, {
      direction: "in", channel: "sms", body, from,
      language: lang, englishText: outcome.incoming_english || ""
    });

    if (outcome.learned_name && !person.name) {
      await rememberContact(from, { name: outcome.learned_name });
    }

    const who = person.name ? `${person.name} (${prettyPhone(from)})` : prettyPhone(from);

    if (outcome.mode === "send" && outcome.message) {
      await sendSms(from, outcome.message);
      await appendMessage(key, {
        direction: "out", channel: "sms", body: outcome.message,
        language: lang, englishText: outcome.message_english || ""
      });

      // Richelle asked to see every non-English exchange as it happens, in English,
      // so nothing is said on her behalf in a language she cannot read.
      if (foreign) {
        await notifyOwner(
          `Ivy handled this in ${languageName(lang)}. English copy:\n` +
          `${who} said: "${(outcome.incoming_english || body).slice(0, 300)}"\n` +
          `Ivy replied: "${(outcome.message_english || outcome.message).slice(0, 300)}"`
        );
      }
      return noReply(res);
    }

    // Escalation. Say something to the person now so they are not left hanging,
    // then put the real reply in front of Richelle.
    const holding = outcome.holding_reply ||
      "Thanks for reaching out. Let me check with Richelle and come right back to you.";
    await sendSms(from, holding);
    await appendMessage(key, {
      direction: "out", channel: "sms", body: holding, meta: { holding: true },
      language: lang, englishText: outcome.holding_reply_english || ""
    });

    await createDraft({
      toPhone: from,
      toName: person.name || "",
      body: outcome.message || "",
      reason: outcome.reason || "needs your call",
      conversationKey: key,
      incoming: body,
      language: lang,
      bodyEnglish: outcome.message_english || "",
      incomingEnglish: outcome.incoming_english || "",
      noteForRichelle: outcome.note_for_richelle || ""
    });

    // Record that this chain is running, so the next message from them does not
    // get the same promise all over again. One per conversation is enough.
    if (!openThreads.length) {
      try {
        await openThread({
          conversationKey: key,
          personPhone: from,
          personName: person.name || "",
          summary: outcome.reason || body.slice(0, 80),
          waitingOn: "richelle"
        });
      } catch (err) {
        console.error("[ivy] could not open a thread:", err.message);
      }
    }

    // If this is the only thing waiting she can just say Y. If others are
    // already queued, tell her the number now so she does not have to ask.
    const waiting = await listPendingDrafts();
    const position = waiting.findIndex((d) => d.toPhone === from && d.status === "pending") + 1;
    const howToAnswer = waiting.length <= 1
      ? "Reply Y to send it, N to bin it."
      : `${waiting.length} are waiting now. Reply Y${position || waiting.length} to send this one, N${position || waiting.length} to bin it.`;

    const saidEn = outcome.incoming_english || body;
    const draftEn = outcome.message_english || outcome.message || "(none)";
    await notifyOwner(
      `Ivy needs you. ${who} said: "${saidEn.slice(0, 160)}"\n` +
      (foreign ? `(that was in ${languageName(lang)}; Ivy will reply in ${languageName(lang)})\n` : "") +
      `Why: ${outcome.reason || "not sure"}\n` +
      (outcome.note_for_richelle ? `Ivy says: ${outcome.note_for_richelle.slice(0, 200)}\n` : "") +
      `To send them: "${draftEn.slice(0, 400)}"\n` +
      howToAnswer
    );

    return noReply(res);
  } catch (err) {
    console.error("[ivy] inbound failed:", err);

    // The specific failure Richelle asked to never be silent: the API key.
    const isAuth = /401|authentication|invalid.*api.*key|expired/i.test(err.message || "");
    await notifyOwner(
      isAuth
        ? `Ivy's Claude API key is not working, so she can't answer texts. A text just came in from ${prettyPhone(from)} and went unanswered. Check the key in Secret Manager.`
        : `Ivy hit an error answering ${prettyPhone(from)} and that message went unanswered: ${String(err.message).slice(0, 200)}`
    );
    return noReply(res);
  }
});

/* ==================================================================
   The phone

   Not Ivy holding a conversation yet. A greeting, a voicemail, and Richelle
   knowing straight away that someone called. That is enough to take the
   business line off Beside, which is still quoting payment methods the
   business dropped months ago, and enough that porting the number does not
   drop every caller into silence.
   ================================================================== */

function publicBase(req) {
  if (process.env.PUBLIC_URL) return process.env.PUBLIC_URL.replace(/\/+$/, "");
  const host = req.header("X-Forwarded-Host") || req.get("host");
  return `https://${host}`;
}

app.post("/voice/inbound", async (req, res) => {
  if (!verifyTwilioSignature(req)) {
    console.warn("[ivy] rejected a call webhook that was not signed by Twilio");
    return res.status(403).send("bad signature");
  }

  const from = normalizePhone(req.body.From);
  res.set("Content-Type", "text/xml");
  const base = publicBase(req);

  try {
    const knowledge = await getKnowledge();

    if (from !== ownNumber()) {
      const person = await identify(from).catch(() => ({ kind: "unknown" }));
      const who = person.name ? `${person.name} (${prettyPhone(from)})` : prettyPhone(from);
      notifyOwner(`${who} is on the phone with Ivy now.`).catch(() => {});
    }

    const opener = knowledge.voice_opener ||
      "Thank you for calling The Finishing Touch, this is Ivy. How can I help you today?";

    await appendMessage(from || "unknown", {
      direction: "out", channel: "voice", body: opener, meta: { callOpener: true }
    }).catch(() => {});

    return res.send(sayAndGatherTwiml(opener, {
      actionUrl: `${base}/voice/turn`,
      hintList: SPEECH_HINTS,
      voice: ttsVoice(knowledge)
    }));
  } catch (err) {
    console.error("[ivy] voice greeting failed:", err.message);
    // If anything behind this is broken, fall back to taking a message rather
    // than dropping the caller into silence.
    return res.send(greetingTwiml({}, {
      actionUrl: `${base}/voice/done`,
      transcribeUrl: `${base}/voice/transcription`
    }));
  }
});

/**
 * One turn of the call.
 *
 * Twilio posts what it heard, Ivy answers, and we open another Gather. The
 * loop ends when she decides the call is done, when the caller stops saying
 * anything, or when it has run long enough that a human would be wrapping up.
 */
app.post("/voice/turn", async (req, res) => {
  if (!verifyTwilioSignature(req)) return res.status(403).send("bad signature");

  res.set("Content-Type", "text/xml");
  const base = publicBase(req);
  const from = normalizePhone(req.body.From);
  const key = from || "unknown";
  const heard = String(req.body.SpeechResult || "").trim();
  const silent = req.query.silent === "1" || !heard;

  try {
    // Nothing heard. Try once, then take a message rather than looping at
    // someone who cannot be heard or has walked away.
    if (silent) {
      const misses = Number(req.query.misses || 0) + 1;
      if (misses >= 2) {
        const knowledge = await getKnowledge();
        return res.send(greetingTwiml(knowledge, {
          actionUrl: `${base}/voice/done`,
          transcribeUrl: `${base}/voice/transcription`
        }));
      }
      const k = await getKnowledge().catch(() => ({}));
      return res.send(sayAndGatherTwiml(
        "Sorry, I missed that. You still there?",
        { actionUrl: `${base}/voice/turn?misses=${misses}`, hintList: SPEECH_HINTS, voice: ttsVoice(k) }
      ));
    }

    const [knowledge, person, history] = await Promise.all([
      getKnowledge(),
      identify(from).catch(() => ({ kind: "unknown", name: "" })),
      recentMessages(key, 20)
    ]);

    await appendMessage(key, { direction: "in", channel: "voice", body: heard, from });

    const turnCount = history.filter((m) => m.channel === "voice").length;
    const out = await speak({ knowledge, person, history, heard, turnCount });

    await appendMessage(key, { direction: "out", channel: "voice", body: out.say });

    if (out.caller_name && !person.name) {
      rememberContact(from, { name: out.caller_name }).catch(() => {});
    }

    // Only ever sent because they said yes to it on the call.
    if (out.text_them) {
      sendSms(from, out.text_them).catch((err) =>
        console.error("[ivy] could not text the caller:", err.message));
    }

    if (out.for_richelle) {
      const who = out.caller_name || person.name || prettyPhone(from);
      notifyOwner(`From the call with ${who} (${prettyPhone(from)}):\n${out.for_richelle}`)
        .catch(() => {});
    }

    if (out.end_call) return res.send(sayAndHangupTwiml(out.say, ttsVoice(knowledge)));

    return res.send(sayAndGatherTwiml(out.say, {
      actionUrl: `${base}/voice/turn`,
      hintList: SPEECH_HINTS,
      voice: ttsVoice(knowledge)
    }));
  } catch (err) {
    console.error("[ivy] voice turn failed:", err.message);
    notifyOwner(
      `Ivy broke mid call with ${prettyPhone(from)} and had to take a message instead: ` +
      `${String(err.message).slice(0, 150)}`
    ).catch(() => {});
    // Never hang up on someone because of an error. Fall back to voicemail.
    return res.send(greetingTwiml({}, {
      actionUrl: `${base}/voice/done`,
      transcribeUrl: `${base}/voice/transcription`
    }));
  }
});

app.post("/voice/done", async (req, res) => {
  if (!verifyTwilioSignature(req)) return res.status(403).send("bad signature");
  res.set("Content-Type", "text/xml");

  const from = normalizePhone(req.body.From);
  const recordingUrl = req.body.RecordingUrl || "";
  const seconds = Number(req.body.RecordingDuration || 0);

  // The transcription arrives separately and can take a while, so send the
  // recording link now rather than making her wait for words.
  try {
    if (recordingUrl && seconds > 0) {
      await appendMessage(from || "unknown", {
        direction: "in", channel: "voice",
        body: `[voicemail, ${seconds}s] ${recordingUrl}.mp3`, from
      });
      await notifyOwner(
        `Voicemail from ${prettyPhone(from)}, ${seconds} seconds.\n${recordingUrl}.mp3\n` +
        `I'll send the transcript when it comes through.`
      );
    }
  } catch (err) {
    console.error("[ivy] voicemail handling failed:", err.message);
  }

  const k = await getKnowledge().catch(() => ({}));
  return res.send(thanksTwiml(ttsVoice(k)));
});

app.post("/voice/transcription", async (req, res) => {
  if (!verifyTwilioSignature(req)) return res.status(403).send("bad signature");

  const from = normalizePhone(req.body.From || req.body.Caller);
  const text = String(req.body.TranscriptionText || "").trim();
  const status = req.body.TranscriptionStatus || "";

  try {
    if (text) {
      await appendMessage(from || "unknown", {
        direction: "in", channel: "voice", body: text, from,
        meta: { transcription: true }
      });
      await notifyOwner(`Transcript of that voicemail from ${prettyPhone(from)}:\n"${text.slice(0, 600)}"`);
    } else if (status && status !== "completed") {
      await notifyOwner(
        `That voicemail from ${prettyPhone(from)} couldn't be transcribed. The recording is in the message above.`
      );
    }
  } catch (err) {
    console.error("[ivy] transcription handling failed:", err.message);
  }

  res.set("Content-Type", "text/xml");
  return res.send(emptyTwiml());
});

/* ==================================================================
   Beside, through Zapier

   Beside answers the business phone. Each time it finishes a call, takes a
   lead, gets a voicemail or a message, a Zap posts the details here. Ivy reads
   it, files it on that person's conversation so every channel lives in one
   thread, and texts Richelle only when there is something for her to do.

   Ivy never contacts the caller from here. Beside already spoke to them.

   The Zap sends JSON. Every field is optional except a phone number or some
   words to read, because Beside's fields vary by event:
     event          call, lead, voicemail, message, voice_note, capture
     id             Beside's id for the call or message, used to ignore repeats
     from_phone     Beside's From Phone Number
     from_name      Beside's From Name
     to_phone       Beside's To Phone Number
     to_name        Beside's To Name
                    (Ivy picks the other person from these using direction;
                    a plain phone and name also work)
     direction      inbound or outbound
     transcript     the transcript (calls)
     text           the message text (texts)
     summary        Beside's own summary, if it gives one
     title          Beside's title for the call
     duration       seconds
     recording_url  link to the recording
   ================================================================== */

function keyMatches(given) {
  if (!BESIDE_KEY || !given) return false;
  const a = Buffer.from(String(given));
  const b = Buffer.from(BESIDE_KEY);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function pick(body, ...names) {
  for (const n of names) {
    const v = body[n];
    if (v !== undefined && v !== null && String(v).trim() !== "") return String(v).trim();
  }
  return "";
}

app.post("/beside/inbound", async (req, res) => {
  if (!BESIDE_KEY) return res.status(503).json({ ok: false, error: "BESIDE_KEY is not set" });
  if (!keyMatches(req.header("X-Ivy-Key"))) {
    console.warn("[ivy] rejected a Beside post with a missing or wrong key");
    return res.status(403).json({ ok: false, error: "bad key" });
  }

  const b = req.body || {};
  const event = pick(b, "event", "type", "kind").toLowerCase() || "call";
  const eventId = pick(b, "id", "call_id", "callId", "message_id", "event_id");
  // Beside sends both ends of the conversation. The other person is whichever
  // end is not one of our own numbers. Beside's direction label cannot be
  // trusted for this: texts Richelle sent out have arrived marked "inbound".
  const fromPhone = normalizePhone(pick(b, "from_phone", "from", "caller"));
  const toPhone = normalizePhone(pick(b, "to_phone", "to"));
  const fromIsUs = OUR_NUMBERS.has(fromPhone);
  const toIsUs = OUR_NUMBERS.has(toPhone);
  let outbound;
  if (fromIsUs && !toIsUs) outbound = true;
  else if (toIsUs && !fromIsUs) outbound = false;
  else outbound = pick(b, "direction").toLowerCase() === "outbound";
  const direction = outbound ? "outbound" : "inbound";
  const phone = normalizePhone(pick(b, "phone", "phone_number", "contact_phone")) ||
    (outbound ? toPhone : fromPhone);
  const givenName = pick(b, "name", "contact_name", "caller_name") ||
    (outbound ? pick(b, "to_name") : pick(b, "from_name"));
  // Talking to ourselves, such as a test call from the business line to itself.
  const selfOnly = (fromIsUs || !fromPhone) && (toIsUs || !toPhone) && !pick(b, "phone", "phone_number", "contact_phone");
  const transcript = pick(b, "transcript", "transcription", "text", "body", "message");
  const title = pick(b, "title");
  const besideSummary = [title, pick(b, "summary", "notes", "description")].filter(Boolean).join("\n");
  const duration = Number(pick(b, "duration", "duration_seconds")) || 0;
  const recordingUrl = pick(b, "recording_url", "recordingUrl", "audio_url");

  if (!phone && !transcript && !besideSummary) {
    return res.status(400).json({ ok: false, error: "nothing to file: no phone and no words" });
  }

  let claim;
  try {
    claim = await claimBesideEvent(eventId);
  } catch (err) {
    console.error("[ivy] could not claim a Beside event:", err.message);
    return res.status(500).json({ ok: false, error: "storage" });
  }
  if (!claim.fresh) return res.json({ ok: true, duplicate: true });

  try {
    const person = phone ? await identify(phone) : { key: "", kind: "unknown", name: "" };
    const knowledge = await getKnowledge();
    const read = await readCall({ knowledge, person, event, direction, transcript, besideSummary });

    const name = person.name || givenName || read.caller_name || "";
    const key = person.key || phone || "beside-unknown";

    // Learn the name if we did not have one, so the next text or call is recognised.
    if (phone && !person.name && (givenName || read.caller_name)) {
      await rememberContact(phone, { name: givenName || read.caller_name });
    }

    // Filed on the same conversation as their texts, so it is one thread per person.
    const label = { call: "Call", voicemail: "Voicemail", message: "Message", lead: "New lead",
                    voice_note: "Voice note", capture: "Note" }[event] || "Beside";
    await appendMessage(key, {
      direction: direction === "outbound" ? "out" : "in",
      channel: "beside",
      body: `[${label} via Beside${duration ? `, ${duration}s` : ""}] ${read.summary}`,
      from: phone,
      meta: {
        source: "beside", event, besideId: eventId || "", intent: read.intent,
        transcript: transcript.slice(0, 6000), recordingUrl
      }
    });

    await saveBesideEvent(claim.ref, {
      status: "filed",
      event, besideId: eventId || "", direction, phone, name, personKind: person.kind || "unknown",
      transcript: transcript.slice(0, 20000), besideSummary, duration, recordingUrl,
      ivy: read
    });

    // Something Richelle sent herself is filed but never alerted on: she already knows.
    if (!outbound && !selfOnly && read.needs_richelle && read.intent !== "spam" && read.intent !== "vendor_or_sales") {
      const who = name ? `${name}${phone ? ` ${prettyPhone(phone)}` : ""}` : (phone ? prettyPhone(phone) : "an unknown caller");
      const extras = [
        read.service ? `Service: ${read.service}` : "",
        read.requested_when ? `When: ${read.requested_when}` : "",
        read.address_or_area ? `Where: ${read.address_or_area}` : ""
      ].filter(Boolean).join("\n");
      await notifyOwner(
        `${label} from ${who} on Beside:\n${read.summary}\n` +
        (extras ? `${extras}\n` : "") +
        (read.for_richelle ? `Next: ${read.for_richelle}` : "")
      );

      try {
        const open = phone ? await listOpenThreads(key) : [];
        if (phone && !open.length) {
          await openThread({
            conversationKey: key, personPhone: phone, personName: name,
            summary: read.for_richelle || read.summary.slice(0, 80), waitingOn: "richelle"
          });
        }
      } catch (err) {
        console.error("[ivy] could not open a thread for a Beside call:", err.message);
      }
    }

    return res.json({ ok: true, filed: true, intent: read.intent, needsRichelle: read.needs_richelle });
  } catch (err) {
    console.error("[ivy] Beside filing failed:", err);
    await saveBesideEvent(claim.ref, { status: "failed", error: String(err.message).slice(0, 500), phone, transcript: transcript.slice(0, 20000) })
      .catch(() => {});
    const isAuth = /401|authentication|invalid.*api.*key|expired/i.test(err.message || "");
    await notifyOwner(
      isAuth
        ? `Ivy's Claude API key is not working, so she could not file a Beside ${event} from ${prettyPhone(phone) || "an unknown number"}. Check the key in Secret Manager.`
        : `Ivy could not file a Beside ${event} from ${prettyPhone(phone) || "an unknown number"}: ${String(err.message).slice(0, 200)}`
    );
    // 200 on purpose: the raw details are saved, and a 500 would make Zapier retry into the same error.
    return res.json({ ok: false, saved: true, error: "filing failed, raw details kept" });
  }
});

/* ==================================================================
   The job notification queue

   ft-job-run.js writes here whenever the crew says on my way, arrived, or
   finished. Nothing has ever read it. This delivers them.
   ================================================================== */

app.post("/tasks/drain-queue", async (req, res) => {
  if (TASK_KEY && req.header("X-Task-Key") !== TASK_KEY) {
    return res.status(403).json({ ok: false, error: "bad task key" });
  }

  const results = { sent: 0, skipped: 0, failed: 0, details: [] };
  try {
    const items = await queuedMessages(25);
    for (const item of items) {
      const to = normalizePhone(item.toPhone || item.phone || "");
      const text = item.body || item.text || item.message || "";

      // Incidents are for Richelle, not the client.
      const destination = item.kind === "incident" ? OWNER_PHONE : to;

      if (!destination || !text) {
        await markQueuedMessage(item.id, "skipped", { skipReason: "no destination or no body" });
        results.skipped++;
        continue;
      }
      try {
        await sendSms(destination, text);
        await markQueuedMessage(item.id, "sent", { sentTo: destination });
        const key = normalizePhone(destination);
        await appendMessage(key, {
          direction: "out", channel: "sms", body: text,
          meta: { source: "job-queue", queueId: item.id, kind: item.kind || "" }
        });
        results.sent++;
      } catch (err) {
        await markQueuedMessage(item.id, "failed", { error: err.message });
        results.failed++;
        results.details.push({ id: item.id, error: err.message });
      }
    }
    res.json({ ok: true, ...results });
  } catch (err) {
    console.error("[ivy] drain failed:", err);
    res.status(500).json({ ok: false, error: err.message, ...results });
  }
});


/* ==================================================================
   The morning briefing

   Cloud Scheduler posts to /tasks/morning-brief each weekday morning with
   the X-Task-Key header. Ivy checks every connected system, writes up what
   needs Richelle today, texts her the short version and saves the full one
   for the Briefing tab on the dashboard.

   This endpoint always demands the key, unlike the older task endpoint,
   because each run costs money and texts Richelle's phone.
   ================================================================== */

app.post("/tasks/morning-brief", async (req, res) => {
  if (!TASK_KEY) return res.status(503).json({ ok: false, error: "TASK_KEY is not set" });
  if (req.header("X-Task-Key") !== TASK_KEY) return res.status(403).json({ ok: false, error: "bad task key" });

  try {
    const { sms, sources, writer } = await runBriefing({ trigger: "schedule" });
    await notifyOwner(sms);
    res.json({ ok: true, writer, sources });
  } catch (err) {
    console.error("[ivy] morning briefing failed:", err);
    await notifyOwner(
      `Good morning Richelle. Ivy couldn't put your briefing together today: ${String(err.message).slice(0, 160)}. ` +
      `Text "brief" to try again.`
    );
    res.status(500).json({ ok: false, error: err.message });
  }
});

/* The dashboard's Refresh button.
   The browser proves who is pressing it with the Firebase sign in it already
   has, so no key ever has to live in the website's public code. */

const OWNER_EMAILS = new Set(
  (process.env.OWNER_EMAILS || "contact.thefinishingtouch.tx@gmail.com,richellestowe.res@gmail.com")
    .split(",").map((e) => e.trim().toLowerCase()).filter(Boolean)
);
const FIREBASE_WEB_API_KEY = process.env.FIREBASE_WEB_API_KEY || "AIzaSyCfMOyKa2uT6BuMiST95Ry96Z7FUH_vYgQ";
const DASHBOARD_ORIGINS = new Set([
  "https://www.thefinishingtouch-tx.com",
  "https://thefinishingtouch-tx.com"
]);

async function signedInOwner(req) {
  const m = String(req.header("Authorization") || "").match(/^Bearer\s+(.+)$/);
  if (!m) return null;
  const r = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${FIREBASE_WEB_API_KEY}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ idToken: m[1] })
  });
  if (!r.ok) return null;
  const data = await r.json();
  const user = (data.users || [])[0];
  const email = String(user?.email || "").toLowerCase();
  return email && OWNER_EMAILS.has(email) ? email : null;
}

app.use("/briefing", (req, res, next) => {
  const origin = req.header("Origin") || "";
  if (DASHBOARD_ORIGINS.has(origin)) {
    res.set("Access-Control-Allow-Origin", origin);
    res.set("Vary", "Origin");
    res.set("Access-Control-Allow-Headers", "Authorization, Content-Type");
    res.set("Access-Control-Allow-Methods", "POST, OPTIONS");
  }
  if (req.method === "OPTIONS") return res.status(204).end();
  next();
});

app.post("/briefing/run", async (req, res) => {
  let who = null;
  try { who = await signedInOwner(req); } catch { /* treated as not signed in */ }
  if (!who) return res.status(403).json({ ok: false, error: "Sign in to the dashboard as the owner first." });

  try {
    const { writer, sources } = await runBriefing({ trigger: `dashboard:${who}` });
    res.json({ ok: true, writer, sources });
  } catch (err) {
    console.error("[ivy] dashboard briefing failed:", err);
    res.status(500).json({ ok: false, error: err.message });
  }
});

/* ==================================================================
   Connecting Gmail and Google Calendar, read only

   Richelle does this once: open
     <ivy url>/google/connect?key=<TASK_KEY>
   while signed in to the business Google account, and press Allow.
   ================================================================== */

const OAUTH_STATE = db.collection("ivyPrivate").doc("googleOAuthState");

app.get("/google/connect", async (req, res) => {
  if (!TASK_KEY || req.query.key !== TASK_KEY) return res.status(403).send("Add ?key= with Ivy's task key to the address.");
  if (!googleConfigured()) return res.status(503).send("GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET need to be set on Ivy first.");
  const state = crypto.randomBytes(24).toString("hex");
  await OAUTH_STATE.set({ state, at: FieldValue.serverTimestamp() });
  res.redirect(consentUrl(`${publicBase(req)}/google/callback`, state));
});

function page(title, body) {
  return `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">` +
    `<title>${title}</title><body style="font-family:-apple-system,Segoe UI,sans-serif;max-width:520px;margin:48px auto;padding:0 16px;color:#2e2c27">` +
    `<h2>${title}</h2><p>${body}</p></body>`;
}

app.get("/google/callback", async (req, res) => {
  try {
    const snap = await OAUTH_STATE.get();
    const expected = snap.exists ? snap.data().state : "";
    if (!req.query.state || req.query.state !== expected) {
      return res.status(403).send(page("That link expired", "Open the connect link again and press Allow."));
    }
    await OAUTH_STATE.delete();
    if (req.query.error) {
      return res.send(page("Not connected", "Google says the request was cancelled. Nothing changed."));
    }
    const { email } = await finishConnect(String(req.query.code || ""), `${publicBase(req)}/google/callback`);
    notifyOwner(`Ivy can now read ${email || "the business"} Gmail and Calendar for your briefing. Read only, nothing is ever sent from it.`)
      .catch(() => {});
    res.send(page("Connected", `Ivy can now read ${email || "this account"}'s inbox and calendar for your morning briefing. ` +
      `She can't send, delete or change anything there. You can close this page.`));
  } catch (err) {
    console.error("[ivy] google connect failed:", err);
    res.status(500).send(page("Something went wrong", String(err.message).replace(/[<>&]/g, "")));
  }
});

/* ==================================================================
   The client portal (profile, messages, invoices, request alerts)
   ================================================================== */

registerPortal(app, { notifyOwner });
registerInbox(app, { signedInOwner, sendDraft, origins: DASHBOARD_ORIGINS });
registerCalendar(app, { signedInOwner, signedInUser, origins: DASHBOARD_ORIGINS, notifyOwner });
registerPayments(app, { signedInOwner, origins: DASHBOARD_ORIGINS });
registerPipeline(app, { notifyOwner, taskKey: TASK_KEY, signedInUser, signedInOwner });

/* ==================================================================
   Start
   ================================================================== */

const port = process.env.PORT || 8080;
app.listen(port, () => {
  console.log(`[ivy] listening on ${port}`);
  console.log(`[ivy] owner phone ${OWNER_PHONE ? "set" : "NOT SET, approvals will be lost"}`);
});
