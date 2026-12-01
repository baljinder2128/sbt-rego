/* SBT Service Watch (GitHub / Firebase version) — maintenance records and service-due tracking for SB Truckin.
   Lives inside Rego Watch and uses the SAME Firebase "vehicles" documents (no double entry, no new database rules).
   Service data is stored on each vehicle document in its own fields, which Rego Watch never touches:
     svcPlans    [{id, name, everyKm, everyDays, lastDate, lastKm, notes, alertSoon, alertOver, alertOverAt}]
     svcRecords  [{id, date, km, planIds, planNames, work, workshop, invoice, cost, notes}]
     odo, odoDate, odoLog [{d, km}]
   The daily GitHub Actions check (reminders/check.mjs) reads the same fields and emails service reminders. */
{
  const $ = id => document.getElementById(id);
  const el = (tag, c, txt) => { const e = document.createElement(tag); if (c) e.className = c; if (txt != null) e.textContent = txt; return e; };
  const btn = (txt, c, fn) => { const b = el("button", "btn " + (c || ""), txt); b.type = "button"; if (fn) b.onclick = fn; return b; };
  const TYPES = { car: "Car", motorcycle: "Motorcycle", truck: "Truck", trailer: "Trailer" };
  const EMAIL_TO = "sbtruckin@outlook.com";

  // ---------- dates & numbers (Melbourne calendar days) ----------
  const todayMel = () => new Intl.DateTimeFormat("en-CA", { timeZone: "Australia/Melbourne", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
  const toUTC = iso => { const p = iso.split("-").map(Number); return Date.UTC(p[0], p[1] - 1, p[2]); };
  const daysBetween = (a, b) => Math.round((toUTC(b) - toUTC(a)) / 86400000);
  const daysLeft = iso => daysBetween(todayMel(), iso);
  const addDays = (iso, n) => new Date(toUTC(iso) + n * 86400000).toISOString().slice(0, 10);
  const dObj = iso => { const p = iso.split("-").map(Number); return new Date(p[0], p[1] - 1, p[2]); };
  const fmt = (iso, o) => iso ? dObj(iso).toLocaleDateString("en-AU", o || { day: "numeric", month: "short", year: "numeric" }) : "—";
  const isNum = v => v !== null && v !== undefined && v !== "" && isFinite(Number(v));
  const km = n => isNum(n) ? Math.round(Number(n)).toLocaleString("en-AU") + " km" : "—";
  const money = n => isNum(n) ? Number(n).toLocaleString("en-AU", { style: "currency", currency: "AUD" }) : "—";
  const dayText = n => n < 0 ? Math.abs(n) + (n === -1 ? " day" : " days") + " overdue" : n === 0 ? "Due today" : n + (n === 1 ? " day" : " days");
  const every = p => [isNum(p.everyKm) && p.everyKm > 0 ? "every " + km(p.everyKm) : "", isNum(p.everyDays) && p.everyDays > 0 ? everyDaysText(p.everyDays) : ""].filter(Boolean).join(" or ") || "No interval set";
  function everyDaysText(d) { d = Number(d); if (d % 365 === 0) return "every " + (d / 365 === 1 ? "12 months" : d / 365 * 12 + " months"); if (d === 182 || d === 183) return "every 6 months"; if (d === 91 || d === 90 || d === 92) return "every 3 months"; if (d % 7 === 0) return "every " + d / 7 + " weeks"; return "every " + d + " days"; }

  // Suggested starting intervals — edit to match the manufacturer's schedule and your NHVAS maintenance plan.
  const TEMPLATES = {
    truck: [
      { name: "Engine service – oil & filters", everyKm: 25000, everyDays: 182 },
      { name: "Grease & chassis lube", everyKm: 10000, everyDays: 42 },
      { name: "Brakes & suspension inspection", everyKm: null, everyDays: 91 },
      { name: "Tyres – check & rotate", everyKm: 20000, everyDays: 91 },
      { name: "Annual safety inspection", everyKm: null, everyDays: 365 }
    ],
    trailer: [
      { name: "Brakes & wheel-ends inspection", everyKm: null, everyDays: 91 },
      { name: "Air, lights & electrical check", everyKm: null, everyDays: 91 },
      { name: "Wheel bearing service", everyKm: null, everyDays: 365 },
      { name: "Annual safety inspection", everyKm: null, everyDays: 365 }
    ],
    car: [
      { name: "Logbook service", everyKm: 15000, everyDays: 365 },
      { name: "Tyres – check & rotate", everyKm: 10000, everyDays: 182 }
    ],
    motorcycle: [
      { name: "Service – oil & filter", everyKm: 6000, everyDays: 365 },
      { name: "Chain & tyres check", everyKm: 1000, everyDays: 91 }
    ]
  };

  // ---------- state ----------
  let db = null; const vdoc = {};
  let vehicles = [], plans = [], records = [], meta = {}, S = { soonDays: 14, soonKm: 2000 };
  const loaded = { v: false, p: false, r: false, m: false };
  let filter = "all", q = "", sheetMode = null;

  // ---------- view shell ----------
  const regoView = document.querySelector("main.gut:not(#svcView)");
  const svcView = $("svcView"), svcIn = $("svcIn");
  svcIn.innerHTML = `
    <section class="kpis" aria-label="Service summary">
      <div class="kpi crit"><small>Overdue</small><b id="sOver">–</b><span>Service items past due</span></div>
      <div class="kpi warn"><small>Due soon</small><b id="sSoon">–</b><span id="sSoonSub">Within 14 days or 2,000 km</span></div>
      <div class="kpi"><small>Serviced this month</small><b id="sMonth">–</b><span id="sMonthSub"></span></div>
      <div class="kpi next"><small>Next service</small><b id="sNext">–</b><span id="sNextSub"></span></div>
    </section>
    <div class="grid">
      <section class="panel" aria-labelledby="svH">
        <div class="ph"><h2 id="svH">Service board</h2><button class="btn sm" type="button" id="sScan">Read invoice</button><button class="btn sm primary" type="button" id="sLogAny">+ Log a service</button></div>
        <div class="tools">
          <div class="seg" id="sFilter" role="group" aria-label="Filter">
            <button type="button" data-f="all" aria-pressed="true">All</button>
            <button type="button" data-f="due" aria-pressed="false">Due / overdue</button>
            <button type="button" data-f="truck" aria-pressed="false">Trucks</button>
            <button type="button" data-f="trailer" aria-pressed="false">Trailers</button>
          </div>
          <label class="search" aria-label="Search">
            <svg width="15" height="15" viewBox="0 0 16 16" aria-hidden="true"><circle cx="7" cy="7" r="5" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="M11 11l3.5 3.5" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>
            <input id="sQ" type="search" placeholder="Search plate, vehicle, service">
          </label>
        </div>
        <div id="sBoard"><div class="empty"><b>Loading your fleet…</b></div></div>
      </section>
      <aside class="side">
        <section class="panel" aria-labelledby="sDueH">
          <div class="ph"><h2 id="sDueH">Due next</h2></div>
          <div class="pb"><ul class="tl" id="sDue"></ul></div>
        </section>
        <section class="panel" aria-labelledby="sPrH">
          <div class="ph"><h2 id="sPrH">Print &amp; export</h2></div>
          <div class="pb prt">
            <label>Report<select id="pRep">
              <option value="schedule">Fleet service schedule</option>
              <option value="history">Service history</option>
              <option value="card">Vehicle maintenance card</option>
            </select></label>
            <label id="pVehL">Vehicle<select id="pVeh"></select></label>
            <label id="pPerL">Period<select id="pPer">
              <option value="all">All time</option>
              <option value="12m">Last 12 months</option>
              <option value="fy">This financial year</option>
              <option value="lfy">Last financial year</option>
              <option value="month">This month</option>
            </select></label>
            <div class="row"><button class="btn primary" type="button" id="pPdf">Save PDF to print</button><button class="btn" type="button" id="pCsv">Excel (CSV)</button></div>
            <p class="muted" id="pMsg">Opens as a PDF you can print or email — on iPhone choose Print from the share sheet.</p>
          </div>
        </section>
        <section class="panel" aria-labelledby="sRecH">
          <div class="ph"><h2 id="sRecH">Recent work</h2></div>
          <div class="pb"><ul class="rec" id="sRec"></ul></div>
        </section>
        <section class="panel" aria-labelledby="sRemH">
          <div class="ph"><h2 id="sRemH">Service reminders</h2><span class="tag">On</span></div>
          <div class="pb rem">
            <div class="line"><span class="ic"><svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><rect x="1.5" y="3" width="13" height="10" rx="2" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M2 4l6 5 6-5" fill="none" stroke="currentColor" stroke-width="1.6"/></svg></span><div><b>Email to ${EMAIL_TO}</b><span id="sRemTxt">Every morning about 7am Melbourne, once the daily check is switched on (see SETUP-SERVICE.txt).</span></div></div>
            <div class="steps"><span class="tag warn" id="sRemSoon">Due soon</span><span class="tag crit">Overdue · weekly until done</span></div>
            <p class="muted">Log the service when it's done. The item resets from that date and odometer, and its reminders stop.</p>
          </div>
        </section>
      </aside>
    </div>`;

  // sheet (own scrim so it doesn't clash with Rego Watch's sheet)
  const scrim = el("div", "scrim"); scrim.hidden = true;
  const sheet = el("div", "sheet"); sheet.hidden = true; sheet.setAttribute("role", "dialog"); sheet.setAttribute("aria-modal", "true");
  sheet.innerHTML = `<header><h2 id="svSheetH"></h2><button class="x" type="button" id="svX" aria-label="Close">×</button></header><form class="svform" id="svForm" autocomplete="off"></form><footer id="svFoot"></footer>`;
  document.body.append(scrim, sheet);
  const sForm = $("svForm"), sFoot = $("svFoot");
  function openSheet(title) { $("svSheetH").textContent = title; sForm.textContent = ""; sFoot.textContent = ""; sForm.onsubmit = e => e.preventDefault(); scrim.hidden = false; sheet.hidden = false; sForm.scrollTop = 0; }
  function closeSheet() { scrim.hidden = true; sheet.hidden = true; sheet.style.width = ""; sheetMode = null; }
  $("svX").onclick = closeSheet; scrim.onclick = closeSheet;
  document.addEventListener("keydown", e => { if (e.key === "Escape" && !sheet.hidden) closeSheet(); });

  function toast(t) { const x = $("toast"); if (!x) return; x.textContent = t; x.hidden = false; clearTimeout(toast._t); toast._t = setTimeout(() => x.hidden = true, 2800); }
  const msgEl = () => { const m = el("span", "msg"); m.setAttribute("role", "status"); return m; };
  const field = (label, input, cls, hint) => { const l = el("label", cls || ""); const s = el("span", null, label); if (hint) { const em = el("em", null, " · " + hint); s.append(em); } l.append(s, input); return l; };
  const inp = (type, val, attrs) => { const i = el("input"); i.type = type; if (val != null) i.value = val; Object.assign(i, attrs || {}); return i; };

  // ---------- tabs / hash routing ----------
  const tabs = $("svcTabs");
  function applyHash() {
    const svc = location.hash === "#service";
    if (regoView) regoView.hidden = svc;
    svcView.hidden = !svc;
    const add = $("addBtn"); if (add) add.hidden = svc; const imp = $("importBtn"); if (imp) imp.hidden = svc;
    for (const a of tabs.querySelectorAll("a")) { if (a.getAttribute("href") === (svc ? "#service" : "#rego")) a.setAttribute("aria-current", "page"); else a.removeAttribute("aria-current"); }
    const badge = document.querySelector(".regob span"), small = document.querySelector(".regob small");
    if (badge) badge.textContent = svc ? "SERVICE" : "REGO";
    if (small) small.textContent = "WATCH";
    document.title = svc ? "SB Truckin Service Watch" : "SB Truckin Rego Watch";
    if (svc) render();
  }
  window.addEventListener("hashchange", applyHash);

  // ---------- due logic (mirrored in the daily reminder check) ----------
  function kmRate(vid) {
    const log = ((meta[vid] || {}).log || []).filter(x => x && x.d && isNum(x.km)).slice().sort((a, b) => a.d < b.d ? -1 : 1);
    if (log.length < 2) return null;
    const a = log[0], b = log[log.length - 1], days = daysBetween(a.d, b.d), dk = b.km - a.km;
    return days >= 7 && dk > 0 ? dk / days : null;
  }
  function vehicleKm(vid) { const m = meta[vid]; return m && isNum(m.odo) ? Number(m.odo) : null; }
  function due(p) {
    const odo = vehicleKm(p.vehicleId);
    const hasDays = isNum(p.everyDays) && p.everyDays > 0, hasKm = isNum(p.everyKm) && p.everyKm > 0;
    const nextDate = hasDays && p.lastDate ? addDays(p.lastDate, Number(p.everyDays)) : null;
    const nextKm = hasKm && isNum(p.lastKm) ? Number(p.lastKm) + Number(p.everyKm) : null;
    const dLeft = nextDate ? daysLeft(nextDate) : null;
    const kLeft = nextKm != null && odo != null ? nextKm - odo : null;
    const rate = kmRate(p.vehicleId);
    const kDays = kLeft != null && rate ? Math.floor(kLeft / rate) : null;
    const r = { nextDate, nextKm, dLeft, kLeft, kDays, odo, state: "ok", sort: 99999, needs: "" };
    if (!nextDate && nextKm == null) { r.state = "unset"; r.needs = (hasDays || hasKm) ? "Enter when it was last done" : "Set an interval"; r.sort = 100000; return r; }
    if (nextKm != null && odo == null && !nextDate) r.needs = "Enter the current odometer";
    if ((dLeft != null && dLeft < 0) || (kLeft != null && kLeft < 0)) r.state = "over";
    else if ((dLeft != null && dLeft <= S.soonDays) || (kLeft != null && kLeft <= S.soonKm) || (kDays != null && kDays <= S.soonDays)) r.state = "soon";
    const cands = [dLeft, kDays, kLeft != null && kLeft < 0 ? -1 : null].filter(x => x != null);
    r.sort = cands.length ? Math.min(...cands) : 99998;
    return r;
  }
  function dueText(p, r) {
    if (r.state === "unset") return r.needs;
    const parts = [];
    if (r.nextDate) parts.push(fmt(r.nextDate) + " (" + dayText(r.dLeft) + ")");
    if (r.nextKm != null) {
      if (r.kLeft == null) parts.push("at " + km(r.nextKm) + " – add current km");
      else if (r.kLeft < 0) parts.push("at " + km(r.nextKm) + " (" + km(-r.kLeft) + " over)");
      else parts.push("at " + km(r.nextKm) + " (" + km(r.kLeft) + " to go" + (r.kDays != null ? ", about " + r.kDays + " days" : "") + ")");
    }
    return "Next due " + parts.join(" or ");
  }
  const stateTag = r => r.state === "over" ? ["crit", "Overdue"] : r.state === "soon" ? ["warn", "Due soon"] : r.state === "unset" ? ["none", "Set up"] : ["", "OK"];
  const rank = s => ({ over: 0, soon: 1, ok: 2, unset: 3 })[s];

  const vName = v => v ? (v.name || TYPES[v.type] || "Vehicle") : "Removed vehicle";
  const fleetNo = v => { if (!v) return ""; const m = (String(v.id) + " " + (v.notes || "")).match(/\bSBT-[A-Z]?\d+\b/i); return m ? m[0].toUpperCase() : ""; };
  const vSort = (a, b) => (fleetNo(a) || "ZZZ" + a.plate).localeCompare(fleetNo(b) || "ZZZ" + b.plate, undefined, { numeric: true });
  const vById = id => vehicles.find(v => v.id === id);
  const plansOf = vid => plans.filter(p => p.vehicleId === vid);
  const shopLines = r => [r.workshop, r.shopAbn ? "ABN " + r.shopAbn : "", r.shopPhone, r.shopEmail].filter(Boolean).join("\n");
  const recsOf = vid => records.filter(r => r.vehicleId === vid).sort((a, b) => (b.date || "").localeCompare(a.date || "") || (b.createdAt || "").localeCompare(a.createdAt || ""));

  // ---------- render ----------
  function render() {
    if (svcView.hidden) return;
    const ready = loaded.v && loaded.p && loaded.m;
    const all = plans.filter(p => vById(p.vehicleId)).map(p => ({ p, r: due(p), v: vById(p.vehicleId) }));
    const over = all.filter(x => x.r.state === "over"), soon = all.filter(x => x.r.state === "soon");
    $("sOver").textContent = ready ? over.length : "–";
    $("sSoon").textContent = ready ? soon.length : "–";
    $("sSoonSub").textContent = "Within " + S.soonDays + " days or " + km(S.soonKm);
    $("sRemSoon").textContent = "Due soon · " + S.soonDays + " days / " + km(S.soonKm);
    const ym = todayMel().slice(0, 7), mrec = records.filter(r => (r.date || "").slice(0, 7) === ym);
    $("sMonth").textContent = loaded.r ? mrec.length : "–";
    const mcost = mrec.reduce((s, r) => s + (isNum(r.cost) ? Number(r.cost) : 0), 0);
    $("sMonthSub").textContent = loaded.r ? (mrec.length ? money(mcost) + " spent" : "Nothing logged yet") : "";
    const upcoming = all.filter(x => x.r.state !== "unset").sort((a, b) => a.r.sort - b.r.sort);
    const nx = upcoming[0];
    $("sNext").textContent = nx ? nx.v.plate + " · " + nx.p.name : "–";
    $("sNextSub").textContent = nx ? dueText(nx.p, nx.r).replace(/^Next due /, "") : (ready ? "Set up service items to start" : "");

    // due list
    const dl = $("sDue"); dl.textContent = "";
    const list = upcoming.filter(x => x.r.state !== "ok" || x.r.sort <= 45).slice(0, 8);
    if (!list.length) { const li = el("li"); li.style.gridTemplateColumns = "1fr"; li.append(el("p", "muted", ready ? "Nothing due in the next 45 days." : "Loading…")); dl.append(li); }
    for (const x of list) {
      const li = el("li"); const c = el("div", "cal");
      if (x.r.nextDate && (x.r.kDays == null || x.r.dLeft <= x.r.kDays)) c.append(el("i", null, fmt(x.r.nextDate, { month: "short" })), el("b", null, String(dObj(x.r.nextDate).getDate())));
      else c.append(el("i", null, "KM"), el("b", null, x.r.kLeft != null ? (x.r.kLeft < 0 ? "!" : Math.round(x.r.kLeft / 1000) + "k") : "?"));
      const t = el("div", "t"); t.append(el("strong", null, x.v.plate), " " + x.p.name); t.append(el("span", null, dueText(x.p, x.r).replace(/^Next due /, "")));
      const [cls, lab] = stateTag(x.r);
      const b = el("button", "link"); b.type = "button"; b.style.textDecoration = "none"; b.append(el("span", "tag " + cls, lab)); b.onclick = () => openLog(x.v.id, [x.p.id]); b.title = "Log this service";
      li.append(c, t, b); dl.append(li);
    }

    // recent work
    const rl = $("sRec"); rl.textContent = "";
    const recent = records.slice().sort((a, b) => (b.date || "").localeCompare(a.date || "") || (b.createdAt || "").localeCompare(a.createdAt || "")).slice(0, 6);
    if (!recent.length) { const li = el("li"); li.append(el("p", "muted", loaded.r ? "No services logged yet. Use + Log a service after each job." : "Loading…")); rl.append(li); }
    for (const r of recent) {
      const v = vById(r.vehicleId), li = el("li"), top = el("div");
      top.className = "wk"; top.append(el("strong", null, v ? v.plate : "—"), " " + (r.work || (r.planNames || []).join(", ") || "Service"));
      li.append(top, el("span", "num", r.cost ? money(r.cost) : ""), el("span", "m", [fmt(r.date), isNum(r.km) ? km(r.km) : "", r.workshop].filter(Boolean).join(" · ")));
      li.style.cursor = "pointer"; li.onclick = () => openRecord(r.id); rl.append(li);
    }

    // board
    const board = $("sBoard"); board.textContent = "";
    if (!loaded.v) { board.append(Object.assign(el("div", "empty"), { innerHTML: "<b>Loading your fleet…</b>" })); return; }
    if (db === false) { const e = el("div", "empty"); e.append(el("b", null, "Sign in to see your fleet"), el("p", "muted", "Use the same login as Rego Watch.")); board.append(e); return; }
    if (!vehicles.length) { const e = el("div", "empty"); e.append(el("b", null, "No vehicles yet"), el("p", "muted", "Add vehicles on the Rego tab. They appear here automatically.")); board.append(e); return; }
    const qq = q.trim().toLowerCase();
    let vs = vehicles.map(v => { const ps = plansOf(v.id).map(p => ({ p, r: due(p) })).sort((a, b) => rank(a.r.state) - rank(b.r.state) || a.r.sort - b.r.sort); const worst = ps.length ? Math.min(...ps.map(x => rank(x.r.state))) : 4; return { v, ps, worst, sort: ps.length ? Math.min(...ps.map(x => x.r.sort)) : 100001 }; });
    if (filter === "due") vs = vs.filter(x => x.worst <= 1);
    else if (filter !== "all") vs = vs.filter(x => x.v.type === filter);
    if (qq) vs = vs.filter(x => [x.v.plate, x.v.name, x.v.id, x.v.notes, ...x.ps.map(y => y.p.name)].filter(Boolean).join(" ").toLowerCase().includes(qq));
    vs.sort((a, b) => a.worst - b.worst || a.sort - b.sort || vSort(a.v, b.v));
    if (!vs.length) { const e = el("div", "empty"); e.append(el("b", null, filter === "due" ? "Nothing due or overdue" : "No matches"), el("p", "muted", filter === "due" ? "Every service item is up to date." : "Try a different search.")); board.append(e); return; }
    for (const x of vs) board.append(card(x));
  }

  function card(x) {
    const { v, ps } = x;
    const row = el("div", "sv" + (x.worst === 0 ? " crit" : x.worst === 1 ? " warn" : ""));
    const plate = el("div", "plate", v.plate || "—"); plate.append(el("small", null, (fleetNo(v) || TYPES[v.type] || "").toUpperCase()));
    const who = el("div", "who");
    const nb = el("button", "link", vName(v)); nb.type = "button"; nb.onclick = () => openVehicle(v.id);
    who.append(nb, el("div", "meta", TYPES[v.type] || ""));
    const o = el("button", "odo"); o.type = "button"; o.title = "Update odometer";
    const m = meta[v.id];
    o.append(el("i", null, v.type === "trailer" ? "Hubo" : "Odo"), document.createTextNode(m && isNum(m.odo) ? km(m.odo) : "Add km"));
    if (m && m.odoDate) o.append(el("i", null, fmt(m.odoDate, { day: "numeric", month: "short" })));
    o.onclick = () => openOdo(v.id); who.append(o);
    const rs = recsOf(v.id);
    if (rs.length) {
      const r = rs[0], ls = el("button", "last"); ls.type = "button"; ls.title = "See service history";
      ls.append(el("b", null, "Last service " + fmt(r.date)), el("span", null, [isNum(r.km) ? km(r.km) : "", r.workshop, isNum(r.cost) ? money(r.cost) : "", rs.length > 1 ? rs.length + " jobs logged" : ""].filter(Boolean).join(" · ")));
      ls.onclick = () => openVehicle(v.id); who.append(ls);
    }
    const acts = el("div", "svacts");
    acts.append(btn("Log service", "sm primary", () => openLog(v.id)), btn("History", "sm", () => openVehicle(v.id)));
    row.append(plate, who, acts);
    if (!ps.length) {
      const s = el("div", "setup"); s.append(el("span", null, recsOf(v.id).length ? "Set up service items to get due dates and email reminders — your logged jobs fill in the last-done dates." : "No service items yet."), btn("Set up service plan", "sm", () => openTemplate(v.id)));
      row.append(s); return row;
    }
    const items = el("div", "items");
    for (const y of ps) {
      const b = el("button", "it2"); b.type = "button"; b.title = "Edit this service item";
      const [cls, lab] = stateTag(y.r);
      b.append(el("b", null, y.p.name), el("span", "tag " + cls, lab), el("span", "d", dueText(y.p, y.r) + " · " + every(y.p)));
      b.onclick = () => openPlan(v.id, y.p.id); items.append(b);
    }
    row.append(items); return row;
  }

  // ---------- writes ----------
  const nowIso = () => new Date().toISOString();
  const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  const clone = x => JSON.parse(JSON.stringify(x == null ? null : x));
  function derive() {
    plans = []; records = []; meta = {};
    for (const v of vehicles) {
      const d = vdoc[v.id] || {};
      (d.svcPlans || []).forEach(p => plans.push({ ...p, vehicleId: v.id }));
      (d.svcRecords || []).forEach(r => records.push({ ...r, vehicleId: v.id }));
      if (isNum(d.odo) || (d.odoLog || []).length) meta[v.id] = { odo: isNum(d.odo) ? Number(d.odo) : null, odoDate: d.odoDate || null, log: d.odoLog || [] };
    }
  }
  // One change to one vehicle's service fields; keeps a local copy so back-to-back saves never lose each other.
  async function mutate(vid, fn) {
    if (!db) { toast("Can't save — sign in first."); return false; }
    const cur = vdoc[vid] || {};
    const d = { svcPlans: clone(cur.svcPlans || []), svcRecords: clone(cur.svcRecords || []), odo: isNum(cur.odo) ? Number(cur.odo) : null, odoDate: cur.odoDate || null, odoLog: clone(cur.odoLog || []) };
    fn(d);
    vdoc[vid] = d; derive(); render();
    try { await db.collection("vehicles").doc(vid).update({ ...clone(d), svcUpdatedAt: nowIso() }); return true; }
    catch (e) { toast("Couldn't save: " + (e && (e.code || e.message) || "try again")); return false; }
  }
  const FIELD = { svc_plans: "svcPlans", svc_records: "svcRecords" };
  async function put(col, id, data, exists) {
    if (col === "svc_vehicles") return (await mutate(id, d => { if (data.log) d.odoLog = data.log; if ("odo" in data) d.odo = data.odo; if ("odoDate" in data) d.odoDate = data.odoDate; })) ? id : false;
    const list = col === "svc_plans" ? plans : records;
    const vid = data.vehicleId || ((list.find(x => x.id === id) || {}).vehicleId);
    if (!vid) { toast("Couldn't find that vehicle."); return false; }
    id = id || newId();
    const ok = await mutate(vid, d => {
      const arr = d[FIELD[col]], i = arr.findIndex(x => x.id === id);
      const obj = { ...(i >= 0 ? arr[i] : { createdAt: nowIso() }), ...data, id, updatedAt: nowIso() };
      delete obj.vehicleId;
      if (i >= 0) arr[i] = obj; else arr.push(obj);
    });
    return ok ? id : false;
  }
  async function del(col, id) {
    const list = col === "svc_plans" ? plans : records, it = list.find(x => x.id === id);
    if (!it) return true;
    return mutate(it.vehicleId, d => { d[FIELD[col]] = d[FIELD[col]].filter(x => x.id !== id); });
  }
  async function bumpOdo(vid, kmv, date) {
    if (!isNum(kmv)) return;
    kmv = Math.round(Number(kmv));
    const m = meta[vid];
    let log = ((m && m.log) || []).filter(x => x && x.d !== date);
    const sameDay = ((m && m.log) || []).find(x => x && x.d === date);
    log.push({ d: date, km: sameDay ? Math.max(sameDay.km, kmv) : kmv });
    log.sort((a, b) => a.d < b.d ? -1 : 1); log = log.slice(-24);
    const latest = log[log.length - 1];
    const body = { log, odo: latest.km, odoDate: latest.d };
    await put("svc_vehicles", vid, body, !!m);
  }

  // ---------- sheets ----------
  function vehSelect(selected) {
    const s = el("select"); s.required = true;
    for (const v of vehicles.slice().sort(vSort)) { const o = el("option", null, v.plate + " · " + vName(v)); o.value = v.id; if (v.id === selected) o.selected = true; s.append(o); }
    return s;
  }

  // ---------- read an invoice / job card (PDF or photo) — runs on this device, free ----------
  const PDFJS = "https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/";
  const TESS = "https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/tesseract.min.js";
  const scriptP = {};
  const loadScript = src => scriptP[src] || (scriptP[src] = new Promise((res, rej) => { const s = document.createElement("script"); s.src = src; s.onload = res; s.onerror = () => { delete scriptP[src]; rej(new Error("Couldn't load the reader. Check your internet connection.")); }; document.head.append(s); }));
  // Merge text pieces that sit on top of each other (fake-bold PDFs print each word twice, slightly shifted).
  function mergeStr(a, b) {
    if (a.includes(b)) return a; if (b.includes(a)) return b;
    for (let k = Math.min(a.length, b.length); k > 0; k--) if (a.endsWith(b.slice(0, k))) return a + b.slice(k);
    return a + b;
  }
  function itemsToLines(items) {
    const its = items.filter(i => i.str && i.str.trim()).map(i => ({ s: i.str, x: i.transform[4], y: i.transform[5], w: i.width || 0 }));
    its.sort((a, b) => b.y - a.y || a.x - b.x);
    const rows = [];
    for (const it of its) { const r = rows.find(r => Math.abs(r.y - it.y) <= 2); if (r) r.items.push(it); else rows.push({ y: it.y, items: [it] }); }
    rows.sort((a, b) => b.y - a.y);
    return rows.map(r => {
      const xs = r.items.sort((a, b) => a.x - b.x), parts = [];
      for (const it of xs) {
        const last = parts[parts.length - 1];
        if (last && it.x < last.end - 1) { last.s = mergeStr(last.s, it.s); last.end = Math.max(last.end, it.x + it.w); }
        else parts.push({ s: it.s, x: it.x, end: it.x + it.w, gap: last ? it.x - last.end : 0 });
      }
      return parts.map((p, i) => (i ? (p.gap > 8 ? "   " : " ") : "") + p.s.trim()).join("").replace(/[ \t]+$/, "");
    }).filter(Boolean);
  }
  async function ocr(img, say) {
    say("Reading the text (first time downloads the reader, about 10 MB)…");
    await loadScript(TESS);
    const r = await window.Tesseract.recognize(img, "eng", { logger: m => { if (m.status === "recognizing text") say("Reading the text… " + Math.round(m.progress * 100) + "%"); } });
    return r.data.text.split("\n").map(s => s.trim()).filter(Boolean);
  }
  async function readFile(file, say) {
    const isPdf = file.type === "application/pdf" || /\.pdf$/i.test(file.name);
    if (!isPdf) return { lines: await ocr(file, say), title: "" };
    say("Opening PDF…");
    await loadScript(PDFJS + "pdf.min.js");
    window.pdfjsLib.GlobalWorkerOptions.workerSrc = PDFJS + "pdf.worker.min.js";
    const pdf = await window.pdfjsLib.getDocument({ data: new Uint8Array(await file.arrayBuffer()) }).promise;
    let title = ""; try { title = ((await pdf.getMetadata()).info || {}).Title || ""; } catch (e) {}
    const n = Math.min(pdf.numPages, 5); let lines = [];
    for (let i = 1; i <= n; i++) { const pg = await pdf.getPage(i); lines = lines.concat(itemsToLines((await pg.getTextContent()).items)); }
    if (lines.join("").replace(/\s/g, "").length > 40) return { lines, title };
    // scanned PDF: turn each page into a picture and read it
    lines = [];
    for (let i = 1; i <= n; i++) {
      const pg = await pdf.getPage(i), vp = pg.getViewport({ scale: 2 }), c = document.createElement("canvas");
      c.width = vp.width; c.height = vp.height; await pg.render({ canvasContext: c.getContext("2d"), viewport: vp }).promise;
      lines = lines.concat(await ocr(c, say));
    }
    return { lines, title };
  }

  const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12 };
  const iso = (y, m, d) => { y = Number(y); if (y < 100) y += 2000; m = Number(m); d = Number(d); if (!(m >= 1 && m <= 12 && d >= 1 && d <= 31)) return null; return y + "-" + String(m).padStart(2, "0") + "-" + String(d).padStart(2, "0"); };
  function datesIn(s) {
    const out = []; let m;
    const r1 = /\b(\d{1,2})[\/.\-](\d{1,2})[\/.\-](\d{4}|\d{2})\b/g; while ((m = r1.exec(s))) out.push(iso(m[3], m[2], m[1]));
    const r2 = /\b(\d{4})-(\d{2})-(\d{2})\b/g; while ((m = r2.exec(s))) out.push(iso(m[1], m[2], m[3]));
    const r3 = /\b(\d{1,2})(?:st|nd|rd|th)?\s+(jan|feb|mar|apr|may|jun|jul|aug|sept?|oct|nov|dec)[a-z]*\.?,?\s+(\d{4})\b/gi; while ((m = r3.exec(s))) out.push(iso(m[3], MONTHS[m[2].toLowerCase()], m[1]));
    const r4 = /\b(jan|feb|mar|apr|may|jun|jul|aug|sept?|oct|nov|dec)[a-z]*\.?\s+(\d{1,2}),?\s+(\d{4})\b/gi; while ((m = r4.exec(s))) out.push(iso(m[3], MONTHS[m[1].toLowerCase()], m[2]));
    return out.filter(Boolean);
  }
  const moneyIn = s => { const out = []; let m; const r = /(?:\$|AUD\s*\$?)?\s?(\d{1,3}(?:,\d{3})+(?:\.\d{1,2})?|\d+\.\d{2})\b/g; while ((m = r.exec(s))) out.push(Number(m[1].replace(/,/g, ""))); return out; };
  const flatTxt = s => String(s || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  const WORK_KW = /\b(service|serviced|oil|filters?|greas\w*|lube|brakes?|pads|shoes|drums?|rotors?|tyres?|tires?|wheels?|bearings?|seals?|inspect\w*|check\w*|replace\w*|fit\w*|supply|repair\w*|adjust\w*|coolant|fluid|belts?|hoses?|battery|lights?|globes?|airbags?|air bags?|suspension|clutch|gearbox|diff|diesel|injectors?|turbo|alternator|starter|labour|labor|roadworth\w*|rwc|nhvas|align\w*|rotat\w*|weld\w*|electrical|wiring|aircon|turntable|king ?pin|leaf|spring|bush\w*|dryer|cabin|hella|h7|valve|pump|radiator)\b/i;
  const STOP_LINE = /sub\s*-?\s*total|^total\b|\btotal\b.*\$|\bgst\b|amount due|balance|payment|bank|bsb|acc(?:ount)?\s*(?:no|:)|thank|terms|abn\b|taxable/i;
  const PLAN_KW = [
    [/oil|engine service|filter/i, [/engine\s*service/i, /\boil\b/i, /oil\s*(and|&)\s*filter/i, /\b[ab]\s*-?\s*service\b/i, /\bservice\s*[ab]\b/i, /diesel\s*service/i]],
    [/greas|lube/i, [/greas/i, /\blube\b/i, /lubric/i]],
    [/brake/i, [/brake/i]],
    [/tyre|tire/i, [/tyre|tire/i, /rotat/i]],
    [/safety|roadworth|annual/i, [/safety\s*inspection/i, /roadworth/i, /\brwc\b/i, /nhvas/i, /annual\s*(inspection|safety)/i, /\bcertificate\b/i]],
    [/bearing/i, [/bearing/i]],
    [/air|light|electric/i, [/\bair\s*(system|leak|lines?|bags?|tank)\b/i, /\blights?\b/i, /electric/i, /wiring/i]],
    [/suspension/i, [/suspension/i, /springs?\b/i, /bush/i]]
  ];
  function planHits(ps, text) {
    return ps.filter(p => {
      const ent = PLAN_KW.find(([k]) => k.test(p.name));
      if (ent) return ent[1].some(r => r.test(text));
      const words = p.name.toLowerCase().split(/[^a-z]+/).filter(w => w.length >= 5 && !/service|check|inspection|annual|every/.test(w));
      return words.some(w => new RegExp("\\b" + w, "i").test(text));
    }).map(p => p.id);
  }
  function parseDoc(lines, title) {
    const text = lines.join("\n"), out = {}, flat = flatTxt(text);
    // vehicle: plate, VIN or fleet number printed on the paperwork
    const hits = vehicles.filter(v => {
      const pl = flatTxt(v.plate); if (pl.length >= 4 && flat.includes(pl)) return true;
      const vin = (String(v.notes || "").toUpperCase().match(/\b[A-HJ-NPR-Z0-9]{17}\b/) || [])[0]; if (vin && flat.includes(vin)) return true;
      const fn = fleetNo(v); return fn && new RegExp("\\b" + fn.replace("-", "[-\\s]?") + "\\b", "i").test(text);
    });
    if (hits.length === 1) out.vehicleId = hits[0].id;
    // date: earliest sensible date that isn't a due/expiry date
    const today = todayMel(), oldest = addDays(today, -3 * 365);
    const ds = [];
    lines.forEach(l => { if (/due|expir|next\s*service|valid/i.test(l) && !/invoice\s*date|date\s*of\s*service/i.test(l)) return; datesIn(l).forEach(d => { if (d >= oldest && d <= addDays(today, 1)) ds.push(d); }); });
    if (ds.length) out.date = ds.sort()[0];
    // invoice number
    let inv = null;
    for (let i = 0; i < lines.length && !inv; i++) {
      const l = lines[i], m = l.match(/\b(?:tax\s+)?inv(?:oice)?\.?\s*(?:no|number|num|#)\.?\s*[:#]?\s*([A-Z]{0,5}[-\/]?\d[\w\-\/]{0,15})/i) || l.match(/\binvoice\s*[:#]\s*([A-Z0-9][\w\-\/]{2,15})/i);
      if (m) inv = m[1];
      else if (/^(tax\s+)?invoice(\s*(no|number|#))?\.?:?$/i.test(l.trim()) && lines[i + 1] && /^[A-Z]{0,5}[-\/#]?\d[\w\-\/]{1,15}$/i.test(lines[i + 1].trim())) inv = lines[i + 1].trim();
    }
    if (!inv) { const m = text.match(/\b(INV[-#]?\s?\d{2,})\b/i) || String(title).match(/invoice\s*#?\s*([A-Z0-9][\w\-]{2,})/i); if (m) inv = m[1].replace(/\s/g, ""); }
    if (inv) out.invoice = inv.toUpperCase();
    // total cost
    const LABELS = [/total\s*\(?\s*(inc|incl|including)\.?\s*gst/i, /(amount|balance|total)\s*due/i, /invoice\s*total|grand\s*total|total\s*amount/i, /^(?!.*sub\s*-?\s*total).*\btotal\b/i];
    for (const re of LABELS) {
      for (let i = 0; i < lines.length && out.cost == null; i++) if (re.test(lines[i])) { const a = moneyIn(lines[i]); const b = a.length ? a : moneyIn(lines[i + 1] || ""); if (b.length) out.cost = b[b.length - 1]; }
      if (out.cost != null) break;
    }
    if (out.cost == null) { const all = moneyIn(text); if (all.length) out.cost = Math.max(...all); }
    // odometer
    const om = text.match(/\b(?:odo(?:meter)?|odo\.?\s*reading|hubo(?:meter)?|speedo|mileage|km'?s?\s*(?:reading|in|out)?|kilometres?)\s*[:\-=]?\s*(\d{1,3}(?:[ ,.]\d{3})+|\d{4,7})\b/i) || text.match(/\b(\d{1,3}(?:,\d{3})+|\d{4,7})\s*(?:km|kms|kilometres?)\b/i);
    if (om) { const k = Number(om[1].replace(/[ ,.]/g, "")); if (k >= 100 && k <= 5000000) out.km = k; }
    // workshop: PDF title, else the first business-looking line that isn't SB Truckin
    const skip = /sb\s*truckin|^(tax\s*)?invoice|^page\b|\babn\b|\bph(one)?\b|tel|e-?mail|@|www\.|bill\s*to|^date|^\d|quote|statement/i;
    let shop = String(title || "").split(/\s+[-–|]\s+/)[0];
    if (!shop || /invoice|untitled|microsoft|document/i.test(shop) || shop.length < 3) {
      shop = (lines.slice(0, 15).find(l => !skip.test(l) && /pty|ltd|mechanic|motors|truck|diesel|service|repair|auto|tyre|garage|fleet|engineering/i.test(l)) || lines.slice(0, 6).find(l => !skip.test(l) && /[a-z]{3}/i.test(l)) || "");
    }
    shop = shop.replace(/\s{2,}.*/, "").trim();
    if (shop) out.workshop = shop.replace(/\b[a-z]/g, c => c.toUpperCase()).slice(0, 60);
    // work done: the description lines, without prices, quantities or the plate
    const plates = vehicles.map(v => flatTxt(v.plate)).filter(Boolean);
    let start = lines.findIndex(l => /^(description|item\s*description|work\s*(performed|done|carried out)|job\s*details|details|particulars|services?|labour)\b/i.test(l.trim()));
    const pick = start >= 0 ? lines.slice(start + 1) : lines;
    const groups = [];
    for (const l of pick) {
      if (start >= 0 && STOP_LINE.test(l)) break;
      if (STOP_LINE.test(l)) continue;
      const amts = moneyIn(l);
      let t = l.replace(/(\s+(?:(?:AUD\s*)?\$?\s?\d[\d,]*\.\d{2}|\d{1,3}(?:\.\d+)?\s*(?:ea|hrs?|x)?))+\s*$/i, "").replace(/^\s*(\d+\s*x\s+|\d+\s{2,})/i, "").replace(/\s{2,}/g, " ").trim();
      if (/^(rate|qty|amount|price|unit|total|description)\b/i.test(t)) continue;
      const isPlate = plates.includes(flatTxt(t));
      if (!isPlate && (!t || !/[a-z]{2}/i.test(t))) { if (!t && amts.length && groups.length) {} continue; }
      if (start < 0 && !isPlate && !WORK_KW.test(t)) continue;
      if (amts.length) groups.push({ parts: isPlate ? [] : [t], amt: amts[amts.length - 1] });
      else if (!isPlate) { if (groups.length && start >= 0) groups[groups.length - 1].parts.push(t); else groups.push({ parts: [t], amt: null }); }
      if (groups.length >= 14) break;
    }
    const fmtAmt = n => "$" + n.toLocaleString("en-AU", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const work = groups.filter(g => g.parts.length).map(g => g.parts.join(", ") + (g.amt != null ? " – " + fmtAmt(g.amt) : ""));
    if (work.length) out.work = work.join("\n").slice(0, 900);
    out.items = groups.filter(g => g.parts.length).map(g => ({ d: g.parts.join(", "), amt: g.amt }));
    // mechanic contact details (skip SB Truckin's own)
    const own = /sbtruckin|0450\s*045\s*066/i;
    const am = text.match(/\bA\.?B\.?N\.?\s*[:#]?\s*((?:\d\s?){11})(?!\d)/i);
    if (am) { const d = am[1].replace(/\s/g, ""); out.shopAbn = d.slice(0, 2) + " " + d.slice(2, 5) + " " + d.slice(5, 8) + " " + d.slice(8); }
    const em = (text.match(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g) || []).find(e => !own.test(e)); if (em) out.shopEmail = em.toLowerCase();
    for (const l of lines) {
      if (/bsb|acc(ount)?\b|abn|a\.b\.n/i.test(l) || own.test(l)) continue;
      const pm = l.match(/(?:\+?61[\s-]?|\(?0)[2-478]\)?(?:[\s-]?\d){8}(?!\d)|\b1[38]00(?:[\s-]?\d){6}(?!\d)|\b13(?:[\s-]?\d){4}(?!\d)/);
      if (pm && !own.test(pm[0])) { out.shopPhone = pm[0].trim(); break; }
    }
    out.text = text;
    return out;
  }

  // ---------- duplicate jobs: merged automatically ----------
  const invKey = x => String(x || "").toLowerCase().replace(/[^a-z0-9]/g, "");
  function sameJob(a, b) {
    const ia = invKey(a.invoice), ib = invKey(b.invoice);
    if (ia && ib) return ia === ib;                      // two invoice numbers: same only if they match
    const cost = isNum(a.cost) && isNum(b.cost) && Number(a.cost) > 0 && Math.abs(a.cost - b.cost) < 0.01;
    return cost && a.date && b.date && Math.abs(daysBetween(a.date, b.date)) <= 5;
  }
  const jobScore = r => (r.invoice ? 4 : 0) + (r.sourceFile ? 3 : 0) + (r.shopAbn ? 1 : 0) + (r.shopPhone ? 1 : 0) + (r.shopEmail ? 1 : 0) + (r.workshop ? 1 : 0) + (isNum(r.km) ? 1 : 0);
  function mergeJobs(a, b) { // keep the record with the most detail (normally the invoice), fill its gaps from the other
    const [p, q] = jobScore(b) > jobScore(a) ? [b, a] : [a, b], m = { ...p };
    for (const k of ["workshop", "shopAbn", "shopPhone", "shopEmail", "invoice", "cost", "sourceFile"]) if ((m[k] == null || m[k] === "") && q[k] != null && q[k] !== "") m[k] = q[k];
    if (isNum(q.km) && (!isNum(m.km) || q.km > m.km)) m.km = q.km;
    m.planIds = [...new Set([...(p.planIds || []), ...(q.planIds || [])])];
    m.planNames = [...new Set([...(p.planNames || []), ...(q.planNames || [])])];
    const have = ((m.work || "") + " " + (m.notes || "")).toLowerCase();
    const extra = [q.work, q.notes].filter(t => t && !have.includes(t.toLowerCase()));
    if (!m.work) m.work = extra.shift() || "";
    if (extra.length) m.notes = [m.notes, "Also noted: " + extra.join(" / ")].filter(Boolean).join("\n");
    m.id = a.id; m.createdAt = a.createdAt || p.createdAt; // keep the original record
    m.mergedFrom = [...new Set([...(a.mergedFrom || []), ...(b.mergedFrom || []), b.id])];
    return m;
  }
  function dedupe(list) {
    let arr = list.slice(), n = 0, again = true;
    while (again) {
      again = false;
      for (let i = 0; i < arr.length && !again; i++) for (let j = i + 1; j < arr.length && !again; j++)
        if (sameJob(arr[i], arr[j])) { arr[i] = mergeJobs(arr[i], arr[j]); arr.splice(j, 1); n++; again = true; }
    }
    return { arr, n };
  }
  let cleaning = false;
  async function cleanDuplicates() {
    if (cleaning || !db) return; cleaning = true; let total = 0;
    try {
      for (const v of vehicles) {
        const d = vdoc[v.id]; if (!d || (d.svcRecords || []).length < 2) continue;
        const { n } = dedupe(d.svcRecords); if (!n) continue;
        if (await mutate(v.id, x => { x.svcRecords = dedupe(x.svcRecords).arr; })) total += n;
      }
      if (total) toast("Merged " + total + " duplicate job" + (total > 1 ? "s" : "") + " — nothing lost");
    } finally { cleaning = false; }
  }

  function openLog(vid, preChecked, recId) {
    const rec = recId ? records.find(r => r.id === recId) : null;
    if (!vid) vid = rec ? rec.vehicleId : (vehicles[0] && vehicles[0].id);
    if (!vid) { toast("Add a vehicle on the Rego tab first."); return; }
    openSheet(rec ? "Edit service record" : "Log a service"); sheetMode = "log";
    const vs = vehSelect(vid); vs.disabled = !!rec;
    const date = inp("date", rec ? rec.date : todayMel(), { required: true, max: addDays(todayMel(), 1) });
    const m = meta[vid];
    const kmI = inp("number", rec ? rec.km : "", { inputMode: "numeric", min: 0, step: 1, placeholder: m && isNum(m.odo) ? "Last: " + Math.round(m.odo) : "e.g. 812450" });
    const checks = el("div", "checks");
    function fillChecks() {
      checks.textContent = "";
      const ps = plansOf(vs.value);
      checks.append(el("span", "hint", ps.length ? "Which service items were done? They reset from this date and odometer." : "No service items for this vehicle yet — you can still log the job."));
      for (const p of ps) {
        const l = el("label"), c = inp("checkbox"); c.value = p.id;
        c.checked = rec ? (rec.planIds || []).includes(p.id) : (preChecked || []).includes(p.id);
        const r = due(p), t = el("div"); t.append(el("span", null, p.name), el("small", null, stateTag(r)[1] + " · " + every(p)));
        l.append(c, t); checks.append(l);
      }
    }
    vs.onchange = () => { const mm = meta[vs.value]; kmI.placeholder = mm && isNum(mm.odo) ? "Last: " + Math.round(mm.odo) : "e.g. 812450"; fillChecks(); };
    fillChecks();
    const work = el("textarea"); work.maxLength = 900; work.rows = 6; work.value = rec ? rec.work || "" : ""; work.placeholder = "e.g. Engine service – $1,320.00\nAir filter outer – $141.00";
    const shop = inp("text", rec ? rec.workshop : "", { maxLength: 60, placeholder: "Workshop or mechanic" });
    const dlId = "svShops"; let dlist = $(dlId); if (!dlist) { dlist = el("datalist"); dlist.id = dlId; document.body.append(dlist); }
    dlist.textContent = ""; [...new Set(records.map(r => r.workshop).filter(Boolean))].sort().forEach(w => { const o = el("option"); o.value = w; dlist.append(o); });
    shop.setAttribute("list", dlId);
    const abn = inp("text", rec ? rec.shopAbn : "", { maxLength: 20, placeholder: "11 digits", inputMode: "numeric" });
    const phone = inp("tel", rec ? rec.shopPhone : "", { maxLength: 20, placeholder: "04xx xxx xxx" });
    const email = inp("email", rec ? rec.shopEmail : "", { maxLength: 80, placeholder: "mechanic@example.com" });
    shop.addEventListener("change", () => { // fill a known workshop's details from earlier jobs
      const prev = records.filter(r => r.workshop && r.workshop.toLowerCase() === shop.value.trim().toLowerCase()).sort((a, b) => (b.date || "").localeCompare(a.date || ""))[0];
      if (!prev) return;
      if (!abn.value && prev.shopAbn) abn.value = prev.shopAbn; if (!phone.value && prev.shopPhone) phone.value = prev.shopPhone; if (!email.value && prev.shopEmail) email.value = prev.shopEmail;
    });
    const inv = inp("text", rec ? rec.invoice : "", { maxLength: 40, placeholder: "INV-1234" });
    const cost = inp("number", rec ? rec.cost : "", { min: 0, step: "0.01", inputMode: "decimal", placeholder: "0.00" });
    const notes = el("textarea"); notes.maxLength = 500; notes.value = rec ? rec.notes || "" : ""; notes.placeholder = "Parts, defects found, next steps";
    // invoice reader
    const scan = el("div", "scan"), fi = inp("file"); fi.accept = "application/pdf,image/*"; fi.hidden = true;
    const sb = btn("Read invoice or job card", "primary sm"), sm = el("span", "msg", "PDF or photo — fills in the details for you to check.");
    const raw = el("details", "raw"); raw.hidden = true; const rawS = el("summary", null, "Show text read from the file"), rawP = el("pre"); raw.append(rawS, rawP);
    scan.append(sb, sm, fi);
    let srcFile = rec ? rec.sourceFile || "" : "";
    const say = t => { sm.textContent = t; sm.className = "msg"; };
    const setF = (input, v, label, done) => { if (v == null || v === "") return; input.value = v; input.classList.add("auto"); done.push(label); };
    async function readInvoice(file) {
      if (!file) return;
      sb.disabled = true; sForm.querySelectorAll(".auto").forEach(x => x.classList.remove("auto"));
      try {
        const { lines, title } = await readFile(file, say);
        const r = parseDoc(lines, title), done = [];
        if (r.vehicleId && !rec) { if (vs.value !== r.vehicleId) { vs.value = r.vehicleId; vs.onchange(); } vs.classList.add("auto"); done.push("vehicle " + (vById(r.vehicleId) || {}).plate); }
        setF(date, r.date, "date", done); setF(kmI, r.km, "odometer", done); setF(work, r.work, "work done & prices", done);
        setF(shop, r.workshop, "workshop", done); setF(abn, r.shopAbn, "ABN", done); setF(phone, r.shopPhone, "phone", done); setF(email, r.shopEmail, "email", done);
        setF(inv, r.invoice, "invoice no.", done); setF(cost, r.cost != null ? r.cost.toFixed(2) : null, "total", done);
        const hit = planHits(plansOf(vs.value), r.text); let n = 0;
        checks.querySelectorAll("input[type=checkbox]").forEach(c => { if (hit.includes(c.value) && !c.checked) { c.checked = true; n++; } });
        if (n) done.push(n + " service item" + (n > 1 ? "s" : "") + " ticked");
        srcFile = file.name; rawP.textContent = r.text; raw.hidden = false;
        const miss = [!r.vehicleId && !rec ? "vehicle" : "", !r.km ? "odometer" : ""].filter(Boolean);
        sm.textContent = done.length ? "Filled: " + done.join(", ") + "." + (miss.length ? " Please add: " + miss.join(", ") + "." : "") + " Check the highlighted fields, then Save." : "Couldn't find details in this file. Fill them in below.";
        sm.className = done.length ? "msg ok" : "msg err";
      } catch (e) { sm.textContent = (e && e.message) || "Couldn't read that file."; sm.className = "msg err"; }
      sb.disabled = false; fi.value = "";
    }
    sb.onclick = () => fi.click();
    fi.onchange = () => readInvoice(fi.files[0]);
    scan.addEventListener("dragover", e => { e.preventDefault(); scan.classList.add("over"); });
    scan.addEventListener("dragleave", () => scan.classList.remove("over"));
    scan.addEventListener("drop", e => { e.preventDefault(); scan.classList.remove("over"); readInvoice(e.dataTransfer.files[0]); });
    openLog.pick = () => fi.click();
    const mech = el("div", "dsec"); mech.append(el("h3", null, "Mechanic / workshop"));
    sForm.append(scan, raw, field("Vehicle", vs, "full"), field("Date done", date), field("Odometer", kmI, "", "km"), checks,
      field("Work done & prices", work, "full"), field("Invoice no.", inv), field("Total cost (inc GST)", cost, "", "$"),
      mech, field("Workshop / mechanic", shop, "full"), field("ABN", abn), field("Phone", phone), field("Email", email, "full"), field("Notes", notes, "full"));
    const msg = msgEl(), save = btn(rec ? "Save changes" : "Save service", "primary");
    sFoot.append(save, btn("Cancel", "", closeSheet), msg);
    if (rec) {
      const d = btn("Delete record", "sm danger"); d.style.marginLeft = "auto";
      d.onclick = async () => { if (!d.dataset.armed) { d.dataset.armed = "1"; d.textContent = "Tap again to delete"; return; } if (await del("svc_records", rec.id)) { closeSheet(); toast("Service record deleted"); } };
      sFoot.append(d);
    }
    save.onclick = async () => {
      const ids = [...checks.querySelectorAll("input:checked")].map(c => c.value);
      const ps = ids.map(id => plans.find(p => p.id === id)).filter(Boolean);
      if (!date.value) { msg.textContent = "Add the date it was done."; msg.className = "msg err"; return; }
      if (!ids.length && !work.value.trim()) { msg.textContent = "Tick a service item or describe the work done."; msg.className = "msg err"; return; }
      if (kmI.value && Number(kmI.value) < 0) { msg.textContent = "Odometer can't be negative."; msg.className = "msg err"; return; }
      save.disabled = true; msg.textContent = "Saving…"; msg.className = "msg";
      const vid2 = vs.value, kmv = isNum(kmI.value) ? Math.round(Number(kmI.value)) : null;
      const body = { vehicleId: vid2, date: date.value, km: kmv, planIds: ids, planNames: ps.map(p => p.name), work: work.value.trim(), workshop: shop.value.trim(), shopAbn: abn.value.trim(), shopPhone: phone.value.trim(), shopEmail: email.value.trim(), invoice: inv.value.trim(), cost: isNum(cost.value) ? Math.round(Number(cost.value) * 100) / 100 : null, notes: notes.value.trim(), sourceFile: srcFile };
      let saveId = rec ? rec.id : null, merged = null;
      if (!rec) { // same job already logged (e.g. typed in by hand, then read from the invoice)? merge instead of duplicating
        const prev = records.find(r => r.vehicleId === vid2 && sameJob(r, body));
        if (prev) { merged = prev; const pr = { ...prev }; delete pr.vehicleId; const m = mergeJobs(pr, { ...body, id: "new" }); Object.assign(body, m); delete body.id; delete body.mergedFrom; body.vehicleId = vid2; saveId = prev.id; }
      }
      const ok = await put("svc_records", saveId, body, !!saveId);
      if (!ok) { save.disabled = false; msg.textContent = ""; return; }
      for (const p of ps) {
        if (p.lastDate && p.lastDate > date.value) continue; // older job back-entered: don't move the item backwards
        const upd = { lastDate: date.value };
        if (kmv != null) upd.lastKm = kmv; else if (isNum(p.everyKm) && p.everyKm > 0 && vehicleKm(vid2) != null) upd.lastKm = vehicleKm(vid2);
        await put("svc_plans", p.id, upd, true);
      }
      if (kmv != null) await bumpOdo(vid2, kmv, date.value);
      closeSheet(); toast(rec ? "Service record updated" : merged ? "Added to the job already logged on " + fmt(merged.date) + " — no duplicate" : "Service logged for " + (vById(vid2) || {}).plate);
    };
  }
  const openRecord = id => openLog(null, null, id);

  function openOdo(vid) {
    const v = vById(vid), m = meta[vid];
    openSheet("Update " + (v.type === "trailer" ? "hubodometer" : "odometer") + " · " + v.plate); sheetMode = "odo";
    const kmI = inp("number", "", { min: 0, step: 1, inputMode: "numeric", required: true, placeholder: m && isNum(m.odo) ? String(Math.round(m.odo)) : "e.g. 812450" });
    const date = inp("date", todayMel(), { max: addDays(todayMel(), 1) });
    sForm.append(field("Reading", kmI, "", "km"), field("Date", date),
      el("p", "hint", m && isNum(m.odo) ? "Last reading " + km(m.odo) + " on " + fmt(m.odoDate) + ". Regular readings let the app predict when km-based services fall due." : "Enter the current reading. Regular readings let the app predict when km-based services fall due."));
    const msg = msgEl(), save = btn("Save reading", "primary");
    sFoot.append(save, btn("Cancel", "", closeSheet), msg);
    sForm.onsubmit = e => { e.preventDefault(); save.click(); };
    save.onclick = async () => {
      if (!isNum(kmI.value) || Number(kmI.value) < 0) { msg.textContent = "Enter a reading in km."; msg.className = "msg err"; return; }
      if (m && isNum(m.odo) && Number(kmI.value) < m.odo && date.value >= (m.odoDate || "")) { if (!save.dataset.armed) { save.dataset.armed = "1"; msg.textContent = "That's lower than the last reading (" + km(m.odo) + "). Tap Save again if it's right."; msg.className = "msg err"; return; } }
      save.disabled = true;
      if (m && isNum(m.odo) && Number(kmI.value) < m.odo && date.value >= (m.odoDate || "")) await put("svc_vehicles", vid, { odo: Math.round(Number(kmI.value)), odoDate: date.value, log: [{ d: date.value, km: Math.round(Number(kmI.value)) }] }, true);
      else await bumpOdo(vid, kmI.value, date.value);
      closeSheet(); toast(v.plate + " now at " + km(kmI.value));
    };
    setTimeout(() => kmI.focus(), 40);
  }

  function openPlan(vid, pid) {
    const v = vById(vid), p = pid ? plans.find(x => x.id === pid) : null;
    openSheet((p ? "Edit service item · " : "Add service item · ") + v.plate); sheetMode = "plan";
    const name = inp("text", p ? p.name : "", { maxLength: 60, required: true, placeholder: "e.g. Engine service – oil & filters" });
    const eKm = inp("number", p && isNum(p.everyKm) ? p.everyKm : "", { min: 0, step: 500, inputMode: "numeric", placeholder: "e.g. 25000" });
    const eMo = el("select");
    [["", "No time limit"], ["30", "1 month"], ["42", "6 weeks"], ["61", "2 months"], ["91", "3 months"], ["122", "4 months"], ["182", "6 months"], ["273", "9 months"], ["365", "12 months"], ["730", "2 years"], ["custom", "Custom days…"]].forEach(([val, t]) => { const o = el("option", null, t); o.value = val; eMo.append(o); });
    const eDays = inp("number", "", { min: 1, step: 1, inputMode: "numeric", placeholder: "days" });
    const dLabel = field("Every (days)", eDays);
    const cur = p && isNum(p.everyDays) ? String(p.everyDays) : "";
    if ([...eMo.options].some(o => o.value === cur)) { eMo.value = cur; dLabel.hidden = true; } else { eMo.value = "custom"; eDays.value = cur; }
    eMo.onchange = () => { dLabel.hidden = eMo.value !== "custom"; };
    const lDate = inp("date", p ? p.lastDate || "" : "", { max: addDays(todayMel(), 1) });
    const lKm = inp("number", p && isNum(p.lastKm) ? p.lastKm : "", { min: 0, step: 1, inputMode: "numeric", placeholder: "km at last service" });
    const notes = el("textarea"); notes.maxLength = 300; notes.value = p ? p.notes || "" : ""; notes.placeholder = "Parts numbers, oil spec, who does it";
    sForm.append(field("Service item", name, "full"), field("Every (km)", eKm, "", "blank = no km limit"), field("Or every", eMo), dLabel,
      el("p", "hint", "Whichever comes first — km or time — makes it due."),
      field("Last done (date)", lDate), field("Last done (km)", lKm), field("Notes", notes, "full"));
    const msg = msgEl(), save = btn(p ? "Save changes" : "Add item", "primary");
    sFoot.append(save, btn("Cancel", "", closeSheet), msg);
    if (p) {
      const d = btn("Remove item", "sm danger"); d.style.marginLeft = "auto";
      d.onclick = async () => { if (!d.dataset.armed) { d.dataset.armed = "1"; d.textContent = "Tap again to remove"; return; } if (await del("svc_plans", p.id)) { closeSheet(); toast("Removed " + p.name); } };
      sFoot.append(d);
    }
    save.onclick = async () => {
      const days = eMo.value === "custom" ? (isNum(eDays.value) ? Math.round(Number(eDays.value)) : null) : (eMo.value ? Number(eMo.value) : null);
      const kmE = isNum(eKm.value) && Number(eKm.value) > 0 ? Math.round(Number(eKm.value)) : null;
      if (!name.value.trim()) { msg.textContent = "Give the item a name."; msg.className = "msg err"; return; }
      if (!days && !kmE) { msg.textContent = "Set a km interval, a time interval, or both."; msg.className = "msg err"; return; }
      save.disabled = true;
      const body = { vehicleId: vid, name: name.value.trim(), everyKm: kmE, everyDays: days, lastDate: lDate.value || null, lastKm: isNum(lKm.value) ? Math.round(Number(lKm.value)) : null, notes: notes.value.trim() };
      const ok = await put("svc_plans", p ? p.id : null, body, !!p);
      if (ok && body.lastKm != null && body.lastDate) await bumpOdo(vid, body.lastKm, body.lastDate);
      if (ok) { closeSheet(); toast(p ? "Saved " + body.name : "Added " + body.name + " to " + v.plate); } else save.disabled = false;
    };
  }

  function openTemplate(vid) {
    const v = vById(vid), tpl = TEMPLATES[v.type] || TEMPLATES.truck;
    openSheet("Service plan · " + v.plate); sheetMode = "tpl";
    sForm.append(el("p", "hint", "Suggested starting items for a " + (TYPES[v.type] || "vehicle").toLowerCase() + ". Untick what you don't need and adjust intervals to the manufacturer's schedule. Add when each was last done if you know it — you can fill it in later too."));
    const rows = [];
    const hist = recsOf(vid); let pre = 0;
    tpl.forEach(t => {
      const r = el("div", "tpl"), c = inp("checkbox"); c.checked = true; c.setAttribute("aria-label", t.name);
      const nm = el("div", "nm", t.name), iv = el("span", "muted", every(t));
      const ld = inp("date", "", { max: addDays(todayMel(), 1) }), lk = inp("number", "", { min: 0, step: 1, inputMode: "numeric", placeholder: "km" });
      const hr = hist.find(r => planHits([{ id: "x", name: t.name }], [r.work, (r.planNames || []).join(" "), r.notes].join(" ")).length);
      if (hr) { ld.value = hr.date; if (isNum(hr.km)) lk.value = hr.km; ld.classList.add("auto"); if (isNum(hr.km)) lk.classList.add("auto"); pre++; }
      const sub = el("div", "sub");
      sub.append(field("Last done", ld)); if (t.everyKm) sub.append(field("At km", lk));
      r.append(c, nm, iv, el("span"), sub); sForm.append(r); rows.push({ t, c, ld, lk });
    });
    if (pre) sForm.append(el("p", "hint", "Highlighted dates come from this vehicle's logged services — check them."));
    const msg = msgEl(), save = btn("Add these items", "primary");
    sFoot.append(save, btn("Cancel", "", closeSheet), msg);
    save.onclick = async () => {
      const pick = rows.filter(x => x.c.checked); if (!pick.length) { msg.textContent = "Tick at least one item."; msg.className = "msg err"; return; }
      save.disabled = true; msg.textContent = "Adding…";
      let best = null;
      for (const x of pick) {
        const lastKm = isNum(x.lk.value) ? Math.round(Number(x.lk.value)) : null;
        await put("svc_plans", null, { vehicleId: vid, name: x.t.name, everyKm: x.t.everyKm, everyDays: x.t.everyDays, lastDate: x.ld.value || null, lastKm, notes: "" }, false);
        if (lastKm != null && x.ld.value && (!best || x.ld.value > best.d)) best = { d: x.ld.value, km: lastKm };
      }
      if (best) await bumpOdo(vid, best.km, best.d);
      closeSheet(); toast(pick.length + " service items added to " + v.plate);
    };
  }

  function openVehicle(vid) {
    const v = vById(vid); if (!v) return;
    openSheet(v.plate + " · service history"); sheetMode = "veh";
    sheet.style.width = "min(640px,100%)";
    const head = el("div", "vh"), pl = el("div", "plate", v.plate); pl.append(el("small", null, (fleetNo(v) || TYPES[v.type] || "").toUpperCase()));
    const info = el("div"); const m = meta[vid];
    info.append(el("div", "nm", vName(v)), el("div", "muted", [TYPES[v.type], m && isNum(m.odo) ? km(m.odo) + " on " + fmt(m.odoDate) : "No odometer reading yet"].filter(Boolean).join(" · ")));
    head.append(pl, info); sForm.append(head);
    const s1 = el("div", "dsec"); s1.append(el("h3", null, "Service items"));
    const ps = plansOf(vid).map(p => ({ p, r: due(p) })).sort((a, b) => rank(a.r.state) - rank(b.r.state) || a.r.sort - b.r.sort);
    if (!ps.length) s1.append(el("p", "muted", "No service items yet."));
    for (const y of ps) {
      const b = el("button", "it2"); b.type = "button"; const [cls, lab] = stateTag(y.r);
      b.append(el("b", null, y.p.name), el("span", "tag " + cls, lab), el("span", "d", dueText(y.p, y.r) + " · " + every(y.p) + (y.p.lastDate ? " · last " + fmt(y.p.lastDate) + (isNum(y.p.lastKm) ? " at " + km(y.p.lastKm) : "") : "")));
      b.onclick = () => openPlan(vid, y.p.id); s1.append(b);
    }
    const r1 = el("div", "row"); r1.style.display = "flex"; r1.style.gap = "8px"; r1.style.flexWrap = "wrap";
    r1.append(btn("+ Add service item", "sm", () => openPlan(vid)));
    if (!ps.length) r1.append(btn("Use standard plan", "sm", () => openTemplate(vid)));
    s1.append(r1); sForm.append(s1);
    const s2 = el("div", "dsec"); const rs = recsOf(vid);
    const tot = rs.reduce((s, r) => s + (isNum(r.cost) ? Number(r.cost) : 0), 0);
    s2.append(el("h3", null, "History · " + rs.length + (rs.length === 1 ? " job" : " jobs") + (tot ? " · " + money(tot) : "")));
    if (!rs.length) s2.append(el("p", "muted", "Nothing logged yet."));
    else {
      const t = el("table", "htab"), th = el("tr");
      [["Date"], ["Work"], ["Km", "r hide-s"], ["Workshop", "hide-s"], ["Cost", "r"]].forEach(([h, c]) => th.append(el("th", c || "", h)));
      t.append(th);
      for (const r of rs) {
        const tr = el("tr"); tr.style.cursor = "pointer"; tr.onclick = () => openRecord(r.id);
        const w = el("td"); w.append(el("div", null, r.work || (r.planNames || []).join(", ") || "Service"));
        if (r.work && (r.planNames || []).length) w.append(el("div", "muted", r.planNames.join(", ")));
        if (r.invoice) w.append(el("div", "muted", "Inv " + r.invoice));
        tr.append(el("td", "num", fmt(r.date)), w, el("td", "r num hide-s", isNum(r.km) ? Math.round(r.km).toLocaleString("en-AU") : "—"), el("td", "hide-s", shopLines(r) || "—"), el("td", "r num", isNum(r.cost) ? money(r.cost) : "—"));
        t.append(tr);
      }
      s2.append(t);
    }
    sForm.append(s2);
    sFoot.append(btn("Log service", "primary", () => openLog(vid)), btn("Update km", "", () => openOdo(vid)), btn("Print card", "", () => { closeSheet(); makePdf("card", vid, "all"); }));
  }

  // ---------- print & export ----------
  const pRep = $("pRep"), pVeh = $("pVeh"), pPer = $("pPer");
  function fillPrintVeh() {
    const cur = pVeh.value; pVeh.textContent = "";
    if (pRep.value !== "card") { const o = el("option", null, "All vehicles"); o.value = ""; pVeh.append(o); }
    for (const v of vehicles.slice().sort(vSort)) { const o = el("option", null, v.plate + " · " + vName(v)); o.value = v.id; pVeh.append(o); }
    if ([...pVeh.options].some(o => o.value === cur)) pVeh.value = cur;
  }
  function syncPrint() { $("pPerL").hidden = pRep.value !== "history"; $("pCsv").hidden = pRep.value === "card"; fillPrintVeh(); }
  pRep.onchange = syncPrint;
  function period(code) {
    const t = todayMel(), y = Number(t.slice(0, 4)), mo = Number(t.slice(5, 7)), fy = mo >= 7 ? y : y - 1;
    if (code === "12m") return [addDays(t, -365), t, "Last 12 months"];
    if (code === "fy") return [fy + "-07-01", (fy + 1) + "-06-30", "Financial year " + fy + "–" + String(fy + 1).slice(2)];
    if (code === "lfy") return [(fy - 1) + "-07-01", fy + "-06-30", "Financial year " + (fy - 1) + "–" + String(fy).slice(2)];
    if (code === "month") return [t.slice(0, 7) + "-01", t, fmt(t, { month: "long", year: "numeric" })];
    return ["0000-01-01", "9999-12-31", "All time"];
  }
  function scheduleRows(vid) {
    const vs = vehicles.filter(v => !vid || v.id === vid).sort(vSort);
    const rows = [];
    for (const v of vs) for (const y of plansOf(v.id).map(p => ({ p, r: due(p) })).sort((a, b) => rank(a.r.state) - rank(b.r.state) || a.r.sort - b.r.sort))
      rows.push({ v, p: y.p, r: y.r, cells: [fleetNo(v) || "", v.plate, vName(v), y.p.name, every(y.p).replace(/^every /, "").replace(/ or every /, " / "), y.p.lastDate ? fmt(y.p.lastDate) + (isNum(y.p.lastKm) ? "\n" + km(y.p.lastKm) : "") : "Not recorded", y.r.state === "unset" ? y.r.needs : [y.r.nextDate ? fmt(y.r.nextDate) : "", y.r.nextKm != null ? km(y.r.nextKm) : ""].filter(Boolean).join("\n"), stateTag(y.r)[1]] });
    return rows;
  }
  function historyRows(vid, per) {
    const [a, b] = period(per);
    return records.filter(r => (!vid || r.vehicleId === vid) && r.date >= a && r.date <= b)
      .sort((x, y) => (x.date || "").localeCompare(y.date || ""))
      .map(r => { const v = vById(r.vehicleId); return { r, cells: [fmt(r.date), v ? v.plate : "—", isNum(r.km) ? Math.round(r.km).toLocaleString("en-AU") : "", [r.work, (r.planNames || []).length ? "Items: " + r.planNames.join(", ") : "", r.notes ? "Notes: " + r.notes : ""].filter(Boolean).join("\n"), shopLines(r), r.invoice || "", isNum(r.cost) ? money(r.cost) : ""] }; });
  }

  let libP = null;
  function loadLib() {
    if (libP) return libP;
    const add = src => new Promise((res, rej) => { const s = document.createElement("script"); s.src = src; s.onload = res; s.onerror = () => rej(new Error("Couldn't load " + src)); document.head.append(s); });
    libP = add("jspdf.umd.min.js").then(() => add("jspdf.plugin.autotable.min.js")).catch(e => { libP = null; throw e; });
    return libP;
  }
  async function save(filename, data) {
    const type = filename.endsWith(".csv") ? "text/csv" : "application/pdf";
    const blob = data instanceof Blob ? new Blob([data], { type }) : new Blob([data], { type });
    const ios = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
    if (ios && navigator.canShare) {
      try { const f = new File([blob], filename, { type }); if (navigator.canShare({ files: [f] })) { await navigator.share({ files: [f], title: filename }); return true; } }
      catch (e) { if (e && e.name === "AbortError") return false; }
    }
    const url = URL.createObjectURL(blob);
    if (type === "application/pdf" && !ios) { const w = window.open(url, "_blank"); if (w) { setTimeout(() => URL.revokeObjectURL(url), 120000); return true; } }
    const a = document.createElement("a"); a.href = url; a.download = filename; document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 120000); return true;
  }


  async function makePdf(rep, vid, per) {
    const pm = $("pMsg"); pm.textContent = "Preparing PDF…";
    try { await loadLib(); } catch (e) { pm.textContent = "Couldn't load the PDF maker. Check your connection and try again."; return; }
    const { jsPDF } = window.jspdf;
    const land = rep !== "card";
    const doc = new jsPDF({ orientation: land ? "landscape" : "portrait", unit: "mm", format: "a4" });
    const W = doc.internal.pageSize.getWidth(), H = doc.internal.pageSize.getHeight();
    const logo = document.querySelector(".logo img");
    const v = vid ? vById(vid) : null;
    const titles = { schedule: "Fleet service schedule", history: "Service history", card: "Vehicle maintenance card" };
    let sub = "";
    if (rep === "history") sub = (v ? v.plate + " · " + vName(v) : "All vehicles") + " · " + period(per)[2];
    if (rep === "schedule") sub = (v ? v.plate + " · " + vName(v) : "All vehicles") + " · due-soon warning " + S.soonDays + " days / " + km(S.soonKm);
    if (rep === "card") sub = v.plate + " · " + vName(v) + (fleetNo(v) ? " · " + fleetNo(v) : "");
    const header = () => {
      doc.setFillColor(20, 23, 27); doc.rect(0, 0, W, 22, "F"); doc.setFillColor(225, 6, 0); doc.rect(0, 22, W, 1.4, "F");
      try { if (logo && logo.src.startsWith("data:image")) doc.addImage(logo.src, "PNG", 10, 3.5, 30, 15); } catch (e) {}
      doc.setTextColor(255); doc.setFont("helvetica", "bold"); doc.setFontSize(15); doc.text("SB Truckin Pty Ltd", 44, 11);
      doc.setFont("helvetica", "normal"); doc.setFontSize(9); doc.text("Tarneit VIC · 0450 045 066 · sbtruckin@outlook.com", 44, 17);
      doc.setFont("helvetica", "bold"); doc.setFontSize(12); doc.text(titles[rep], W - 10, 11, { align: "right" });
      doc.setFont("helvetica", "normal"); doc.setFontSize(8.5); doc.text("Printed " + fmt(todayMel(), { day: "numeric", month: "long", year: "numeric" }), W - 10, 17, { align: "right" });
      doc.setTextColor(20);
    };
    const footer = () => {
      const n = doc.internal.getNumberOfPages();
      for (let i = 1; i <= n; i++) { doc.setPage(i); doc.setFontSize(8); doc.setTextColor(110); doc.text("SB Truckin Service Watch · maintenance record", 10, H - 6); doc.text("Page " + i + " of " + n, W - 10, H - 6, { align: "right" }); }
    };
    const base = { theme: "grid", margin: { top: 30, left: 10, right: 10, bottom: 14 }, styles: { fontSize: 8.5, cellPadding: 2, valign: "top", lineColor: [218, 221, 226], textColor: [17, 20, 24] }, headStyles: { fillColor: [35, 39, 45], textColor: 255, fontStyle: "bold" }, alternateRowStyles: { fillColor: [246, 248, 251] }, didDrawPage: header };
    const statusColour = data => { if (data.section !== "body") return; const t = String(data.cell.raw || ""); if (t === "Overdue") { data.cell.styles.textColor = [196, 30, 20]; data.cell.styles.fontStyle = "bold"; } else if (t === "Due soon") { data.cell.styles.textColor = [166, 95, 0]; data.cell.styles.fontStyle = "bold"; } };
    header();
    doc.setFontSize(11); doc.setFont("helvetica", "bold"); doc.text(sub, 10, 30);
    doc.setFont("helvetica", "normal");
    let startY = 34;

    if (rep === "schedule") {
      const rows = scheduleRows(vid);
      const over = rows.filter(x => x.r.state === "over").length, soon = rows.filter(x => x.r.state === "soon").length;
      doc.setFontSize(9); doc.setTextColor(86, 96, 108); doc.text(rows.length + " service items · " + over + " overdue · " + soon + " due soon", 10, startY + 1); doc.setTextColor(20); startY += 5;
      doc.autoTable({ ...base, startY, head: [["Fleet no", "Plate", "Vehicle", "Service item", "Interval", "Last done", "Next due", "Status"]], body: rows.map(x => x.cells),
        columnStyles: { 0: { cellWidth: 18 }, 1: { cellWidth: 20, fontStyle: "bold" }, 2: { cellWidth: 42 }, 4: { cellWidth: 36 }, 5: { cellWidth: 30 }, 6: { cellWidth: 32 }, 7: { cellWidth: 20 } }, didParseCell: statusColour });
      if (!rows.length) doc.text("No service items set up yet.", 10, startY + 14);
    }
    if (rep === "history") {
      const rows = historyRows(vid, per), tot = rows.reduce((s, x) => s + (isNum(x.r.cost) ? Number(x.r.cost) : 0), 0);
      doc.autoTable({ ...base, startY, head: [["Date", "Plate", "Odometer", "Work done", "Workshop", "Invoice", "Cost"]], body: rows.map(x => x.cells),
        foot: rows.length ? [["", "", "", rows.length + (rows.length === 1 ? " job" : " jobs"), "", "Total", money(tot)]] : undefined, footStyles: { fillColor: [231, 233, 236], textColor: 20, fontStyle: "bold" },
        columnStyles: { 0: { cellWidth: 24 }, 1: { cellWidth: 20, fontStyle: "bold" }, 2: { cellWidth: 22, halign: "right" }, 4: { cellWidth: 38 }, 5: { cellWidth: 24 }, 6: { cellWidth: 24, halign: "right" } } });
      if (!rows.length) doc.text("No services logged in this period.", 10, startY + 14);
    }
    if (rep === "card") {
      const m = meta[vid];
      const facts = [["Plate", v.plate], ["Vehicle", vName(v)], ["Type", TYPES[v.type] || ""], ["Fleet no", fleetNo(v) || "—"], ["Odometer", m && isNum(m.odo) ? km(m.odo) + " (" + fmt(m.odoDate) + ")" : "Not recorded"], ["Rego expiry", v.expiry ? fmt(v.expiry) : "—"], ["Notes", v.notes || "—"]];
      doc.autoTable({ ...base, startY, theme: "plain", styles: { fontSize: 9, cellPadding: 1.5 }, columnStyles: { 0: { cellWidth: 30, fontStyle: "bold", textColor: [86, 96, 108] } }, body: facts });
      let y = doc.lastAutoTable.finalY + 6;
      doc.setFontSize(11); doc.setFont("helvetica", "bold"); doc.text("Service schedule", 10, y); doc.setFont("helvetica", "normal");
      const rows = scheduleRows(vid).map(x => x.cells.slice(3));
      doc.autoTable({ ...base, startY: y + 2, head: [["Service item", "Interval", "Last done", "Next due", "Status"]], body: rows.length ? rows : [["No service items set up", "", "", "", ""]], didParseCell: statusColour, columnStyles: { 4: { cellWidth: 20 } } });
      y = doc.lastAutoTable.finalY + 6;
      doc.setFontSize(11); doc.setFont("helvetica", "bold"); doc.text("Service history", 10, y); doc.setFont("helvetica", "normal");
      const hr = historyRows(vid, "all"), tot = hr.reduce((s, x) => s + (isNum(x.r.cost) ? Number(x.r.cost) : 0), 0);
      doc.autoTable({ ...base, startY: y + 2, head: [["Date", "Odometer", "Work done", "Workshop", "Invoice", "Cost"]], body: hr.length ? hr.map(x => [x.cells[0], x.cells[2], x.cells[3], x.cells[4], x.cells[5], x.cells[6]]) : [["", "", "Nothing logged yet", "", "", ""]],
        foot: hr.length ? [["", "", hr.length + (hr.length === 1 ? " job" : " jobs"), "", "Total", money(tot)]] : undefined, footStyles: { fillColor: [231, 233, 236], textColor: 20, fontStyle: "bold" },
        columnStyles: { 0: { cellWidth: 22 }, 1: { cellWidth: 20, halign: "right" }, 3: { cellWidth: 30 }, 4: { cellWidth: 20 }, 5: { cellWidth: 22, halign: "right" } } });
      y = doc.lastAutoTable.finalY + 12; if (y > H - 30) { doc.addPage(); header(); y = 40; }
      doc.setFontSize(9); doc.setTextColor(86, 96, 108);
      doc.text("Checked by: ______________________________     Signature: ____________________     Date: ______________", 10, y);
    }
    footer();
    const stamp = todayMel();
    const fname = rep === "card" ? `SBT maintenance card ${v.plate} ${stamp}.pdf` : rep === "history" ? `SBT service history ${v ? v.plate + " " : ""}${stamp}.pdf` : `SBT fleet service schedule ${stamp}.pdf`;
    const ok = await save(fname, doc.output("blob"));
    pm.textContent = ok ? fname + " is ready — print it from the PDF viewer (Ctrl+P on Windows)." : "Opens as a PDF you can print or email — on iPhone choose Print from the share sheet.";
  }

  function csvCell(x) { x = String(x == null ? "" : x).replace(/\r?\n/g, " | "); if (/^[=+\-@]/.test(x)) x = "'" + x; return '"' + x.replace(/"/g, '""') + '"'; }
  async function makeCsv(rep, vid, per) {
    let head, rows;
    if (rep === "schedule") { head = ["Fleet no", "Plate", "Vehicle", "Service item", "Every km", "Every days", "Last done", "Last km", "Next due date", "Next due km", "Status"]; rows = scheduleRows(vid).map(x => [fleetNo(x.v), x.v.plate, vName(x.v), x.p.name, x.p.everyKm || "", x.p.everyDays || "", x.p.lastDate || "", isNum(x.p.lastKm) ? x.p.lastKm : "", x.r.nextDate || "", x.r.nextKm != null ? x.r.nextKm : "", stateTag(x.r)[1]]); }
    else { head = ["Date", "Plate", "Vehicle", "Odometer", "Service items", "Work done", "Workshop", "Workshop ABN", "Workshop phone", "Workshop email", "Invoice", "Cost", "Notes"]; rows = historyRows(vid, per).map(x => { const v = vById(x.r.vehicleId); return [x.r.date, v ? v.plate : "", vName(v), isNum(x.r.km) ? x.r.km : "", (x.r.planNames || []).join(", "), x.r.work || "", x.r.workshop || "", x.r.shopAbn || "", x.r.shopPhone || "", x.r.shopEmail || "", x.r.invoice || "", isNum(x.r.cost) ? Number(x.r.cost).toFixed(2) : "", x.r.notes || ""]; }); }
    const text = "﻿" + [head, ...rows].map(r => r.map(csvCell).join(",")).join("\r\n");
    const ok = await save(`SBT ${rep === "schedule" ? "service schedule" : "service history"} ${todayMel()}.csv`, text);
    if (ok) $("pMsg").textContent = "Saved. Opens in Excel.";
  }
  $("pPdf").onclick = () => { if (pRep.value === "card" && !pVeh.value) { toast("Pick a vehicle"); return; } makePdf(pRep.value, pVeh.value || null, pPer.value); };
  $("pCsv").onclick = () => makeCsv(pRep.value, pVeh.value || null, pPer.value);

  // ---------- toolbar ----------
  $("sFilter").addEventListener("click", e => { const b = e.target.closest("button[data-f]"); if (!b) return; filter = b.dataset.f; for (const x of $("sFilter").querySelectorAll("button")) x.setAttribute("aria-pressed", String(x === b)); render(); });
  $("sQ").addEventListener("input", e => { q = e.target.value; render(); });
  $("sLogAny").onclick = () => openLog(null);
  $("sScan").onclick = () => { openLog(null); if (openLog.pick) openLog.pick(); };

  // ---------- data (Firebase, same sign-in as Rego Watch) ----------
  applyHash(); syncPrint();
  try {
    const auth = firebase.auth(), fs = firebase.firestore();
    let un = null;
    auth.onAuthStateChanged(u => {
      if (un) { un(); un = null; }
      if (!u) { db = false; vehicles = []; derive(); loaded.v = loaded.p = loaded.r = loaded.m = true; render(); return; }
      db = fs;
      un = fs.collection("vehicles").onSnapshot(snap => {
        vehicles = snap.docs.map(d => ({ id: d.id, ...d.data() }));
        for (const v of vehicles) vdoc[v.id] = { svcPlans: v.svcPlans || [], svcRecords: v.svcRecords || [], odo: isNum(v.odo) ? Number(v.odo) : null, odoDate: v.odoDate || null, odoLog: v.odoLog || [] };
        derive(); loaded.v = loaded.p = loaded.r = loaded.m = true; fillPrintVeh(); render();
        setTimeout(cleanDuplicates, 1500);
      }, () => toast("Couldn't load service data. Refresh to try again."));
    });
  } catch (e) { db = false; loaded.v = loaded.p = loaded.r = loaded.m = true; render(); }
  setInterval(render, 10 * 60 * 1000);
}
