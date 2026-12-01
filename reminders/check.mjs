// SB Truckin Service Watch — daily service-due email.
// Runs free on GitHub Actions. Reads the same Firebase "vehicles" documents as the app,
// works out which service items are due soon / overdue (same rules as the app) and emails a summary.
// Secrets needed (GitHub repo > Settings > Secrets and variables > Actions):
//   FIREBASE_SERVICE_ACCOUNT  the whole JSON key file from Firebase > Project settings > Service accounts
//   SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS, MAIL_FROM   your email sending account (see SETUP-SERVICE.txt)
// Optional: MAIL_TO (default sbtruckin@outlook.com), SOON_DAYS (14), SOON_KM (2000), FORCE=1 to email even if nothing new.
import { initializeApp, cert } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";
import nodemailer from "nodemailer";

const env = process.env;
const SOON_DAYS = Number(env.SOON_DAYS || 14), SOON_KM = Number(env.SOON_KM || 2000);
const MAIL_TO = env.MAIL_TO || "sbtruckin@outlook.com";
const FORCE = env.FORCE === "1" || env.FORCE === "true";
const APP_URL = env.APP_URL || "https://baljinder2128.github.io/sbt-rego/#service";

const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Australia/Melbourne", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
const toUTC = iso => { const [y, m, d] = iso.split("-").map(Number); return Date.UTC(y, m - 1, d); };
const daysBetween = (a, b) => Math.round((toUTC(b) - toUTC(a)) / 86400000);
const addDays = (iso, n) => new Date(toUTC(iso) + n * 86400000).toISOString().slice(0, 10);
const isNum = v => v !== null && v !== undefined && v !== "" && isFinite(Number(v));
const km = n => Math.round(Number(n)).toLocaleString("en-AU") + " km";
const fmt = iso => new Date(toUTC(iso)).toLocaleDateString("en-AU", { timeZone: "UTC", weekday: "short", day: "numeric", month: "short", year: "numeric" });
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

function kmRate(log) {
  const l = (log || []).filter(x => x && x.d && isNum(x.km)).sort((a, b) => a.d < b.d ? -1 : 1);
  if (l.length < 2) return null;
  const a = l[0], b = l[l.length - 1], days = daysBetween(a.d, b.d), dk = b.km - a.km;
  return days >= 7 && dk > 0 ? dk / days : null;
}
function due(p, v) {
  const odo = isNum(v.odo) ? Number(v.odo) : null;
  const nextDate = p.everyDays > 0 && p.lastDate ? addDays(p.lastDate, Number(p.everyDays)) : null;
  const nextKm = p.everyKm > 0 && isNum(p.lastKm) ? Number(p.lastKm) + Number(p.everyKm) : null;
  if (!nextDate && nextKm == null) return null;
  const dLeft = nextDate ? daysBetween(today, nextDate) : null;
  const kLeft = nextKm != null && odo != null ? nextKm - odo : null;
  const rate = kmRate(v.odoLog), kDays = kLeft != null && rate ? Math.floor(kLeft / rate) : null;
  let state = "ok";
  if ((dLeft != null && dLeft < 0) || (kLeft != null && kLeft < 0)) state = "over";
  else if ((dLeft != null && dLeft <= SOON_DAYS) || (kLeft != null && kLeft <= SOON_KM) || (kDays != null && kDays <= SOON_DAYS)) state = "soon";
  const parts = [];
  if (nextDate) parts.push(dLeft < 0 ? `${fmt(nextDate)} (${-dLeft} days overdue)` : `${fmt(nextDate)} (${dLeft === 0 ? "today" : dLeft + " days"})`);
  if (nextKm != null) parts.push(kLeft == null ? `at ${km(nextKm)}` : kLeft < 0 ? `at ${km(nextKm)} (${km(-kLeft)} over)` : `at ${km(nextKm)} (${km(kLeft)} to go${kDays != null ? ", about " + kDays + " days" : ""})`);
  return { state, text: parts.join(" or "), sort: Math.min(...[dLeft, kDays, kLeft != null && kLeft < 0 ? -1 : null].filter(x => x != null), 99999) };
}

initializeApp({ credential: cert(JSON.parse(env.FIREBASE_SERVICE_ACCOUNT)) });
const db = getFirestore();
const snap = await db.collection("vehicles").get();

const alerts = [], updates = new Map();
for (const doc of snap.docs) {
  const v = doc.data();
  const plans = Array.isArray(v.svcPlans) ? v.svcPlans : [];
  let changed = false;
  const next = plans.map(p => {
    const r = due(p, v); if (!r) return p;
    const key = `${p.lastDate ?? ""}|${p.lastKm ?? ""}`;
    let send = false;
    const q = { ...p };
    if (r.state === "soon" && (p.alertSoon !== key || FORCE)) { send = true; q.alertSoon = key; }
    if (r.state === "over" && (p.alertOver !== key || !p.alertOverAt || daysBetween(p.alertOverAt, today) >= 7 || FORCE)) { send = true; q.alertOver = key; q.alertOverAt = today; q.alertSoon = key; }
    if (send) { alerts.push({ plate: v.plate || doc.id, vehicle: v.name || v.type || "", service: p.name, ...r }); changed = true; return q; }
    return p;
  });
  if (changed) updates.set(doc.id, next);
}

if (!alerts.length) { console.log(`${today}: no service alerts.`); process.exit(0); }
alerts.sort((a, b) => (a.state === "over" ? 0 : 1) - (b.state === "over" ? 0 : 1) || a.sort - b.sort);
const nOver = alerts.filter(a => a.state === "over").length;
const subject = nOver ? `URGENT: Service overdue - ${alerts.length} item(s)` : `Service due soon - ${alerts.length} item(s)`;
const rows = alerts.map(a => `<tr><td style="padding:6px 10px;border-bottom:1px solid #ddd;font-family:monospace;font-weight:bold">${esc(a.plate)}</td><td style="padding:6px 10px;border-bottom:1px solid #ddd">${esc(a.vehicle)}</td><td style="padding:6px 10px;border-bottom:1px solid #ddd">${esc(a.service)}</td><td style="padding:6px 10px;border-bottom:1px solid #ddd">${esc(a.text)}</td><td style="padding:6px 10px;border-bottom:1px solid #ddd;font-weight:bold;color:${a.state === "over" ? "#C41E14" : "#A65F00"}">${a.state === "over" ? "OVERDUE" : "Due soon"}</td></tr>`).join("");
const html = `<p>Hi Baljinder,</p><p>These SB Truckin service items need attention:</p>
<table style="border-collapse:collapse;font-family:Arial,sans-serif;font-size:14px"><tr style="background:#14171B;color:#fff"><th style="padding:6px 10px;text-align:left">Plate</th><th style="padding:6px 10px;text-align:left">Vehicle</th><th style="padding:6px 10px;text-align:left">Service</th><th style="padding:6px 10px;text-align:left">Due</th><th style="padding:6px 10px;text-align:left">Status</th></tr>${rows}</table>
<p>When the work is done, log it in the Service tab and the reminder stops: <a href="${APP_URL}">${APP_URL}</a></p>
<p style="color:#666;font-size:12px">Overdue items are repeated weekly until logged. Due soon = within ${SOON_DAYS} days or ${km(SOON_KM)}.</p>`;
const text = alerts.map(a => `${a.state === "over" ? "OVERDUE" : "Due soon"}: ${a.plate} ${a.vehicle} – ${a.service} – ${a.text}`).join("\n") + `\n\nLog the service when done: ${APP_URL}`;

const port = Number(env.SMTP_PORT || 587);
const tx = nodemailer.createTransport({ host: env.SMTP_HOST, port, secure: port === 465, auth: { user: env.SMTP_USER, pass: env.SMTP_PASS } });
await tx.sendMail({ from: env.MAIL_FROM || env.SMTP_USER, to: MAIL_TO, subject, html, text });
console.log(`${today}: emailed ${alerts.length} alert(s) to ${MAIL_TO}.`);

for (const [id, svcPlans] of updates) await db.collection("vehicles").doc(id).update({ svcPlans });
