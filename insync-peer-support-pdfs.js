/*
 * One bookmark for three sites:
 *
 *   InSync (*.insynchcs.com) - open a patient's Facesheet, click the bookmark.
 *     Downloads that patient's last HOW_MANY notes of VISIT_TYPE.
 *     On Park Slope's own InSync (pscmh.insynchcs.com) it downloads three kinds:
 *     the last HOW_MANY Peer Support notes, the last HOW_MANY therapy notes
 *     ("TH - ..." visits, not assessments such as "TH - PA1"), the newest
 *     "Treatment Plan Non-billable" visit, which holds the client's plan, and
 *     the newest "Intake Non-Billable" visit.
 *
 *   Serenity Ops Portal (portal.linksnetwork.com) - open the Peer Report page,
 *     click the bookmark. No questions: for every client card that says
 *     "Reporting available", it downloads that client's last HOW_MANY notes of
 *     VISIT_TYPE, taken from the session notes already loaded on the page.
 *
 *   Dragon (admindragon.com; United Courage, Rayim, NYC4C) - click the bookmark
 *     on any Dragon page while signed in as the worker. Exports, as one JSON:
 *       - all HCBS goals with their objectives (on Goals > HCBS Goals: with the
 *         filters set there), and
 *       - the last DRAGON_SESSIONS confirmed sessions of each client's each
 *         service, with the note filed for each. NYC4C is an Article 31
 *         (MHOTRS) agency: its sessions are on the History screen and its note
 *         is another form, so its entries carry note_form "mhotrs".
 *     The JSON is copied to the clipboard, to paste into pss-crm. No file is saved.
 *     The format is described above runDragon() below.
 *
 * This file is loaded by a small bookmarklet, so any change committed here
 * is picked up the next time the bookmark is clicked (GitHub can take up to
 * ~5 minutes to serve the new version).
 *
 * Bookmark URL (loader - never needs to change):
 * javascript:(()=>{const e="insync-peer-support-pdfs.js",t=["https://raw.githubusercontent.com/mbprotheweb/published/main/"+e,"https://cdn.jsdelivr.net/gh/mbprotheweb/published@main/"+e],n=o=>{o>=t.length?alert("Could not load the Peer Support script from GitHub. It may be blocked by your internet filter."):fetch(t[o]+"?t="+Date.now(),{cache:"no-store"}).then(e=>{if(!e.ok)throw 0;return e.text()}).then(t=>{if(t.indexOf("FSEncounterReload")<0)throw 0;const n=document.createElement("script");n.textContent=t+"\n//# sourceURL="+e,document.documentElement.appendChild(n),n.remove()}).catch(()=>n(o+1))};n(0)})();
 *
 * InSync steps (the same calls InSync makes when you click the Encounter Note icon):
 *   1. Facesheet/FSEncounterReload        -> encounter list, newest first
 *   2. CommonFunctions/SetChartRestrictionSession (per encounter)
 *   3. EncounterNote/EncounterNote        -> note page settings
 *   4. EncounterNote/GetDefaultNote       -> default note + closed-note file path
 *   5. EncounterNote/LoadDefaultNote      -> viewer iframe with a temp PDF link
 *   6. GET the temp PDF and save it
 *   Steps 2-5 run one note at a time: they go through InSync's login session,
 *   and running them together could hand back the wrong note. Step 6 (the PDF
 *   downloads) overlaps with the next note's steps. Unsigned notes are skipped.
 *
 * Portal steps:
 *   1. client cards marked "Reporting available" -> client IDs (from the page)
 *   2. session notes already shown on the page    -> note IDs (from the page; to
 *      reach older notes, pick a bigger "Per page" on the portal first)
 *   3. Notes signed in InSync: POST /api/peer-services/insync-note-pdf
 *      {sessionNoteId} (the same call the "View InSync note" button makes).
 *      Each takes ~20 s because the portal fetches it from InSync, so up to
 *      PORTAL_AT_ONCE run at the same time. Failures that might be temporary
 *      are retried once, one at a time.
 *   4. Notes not in InSync yet (e.g. "Not Started", "Correction awaiting
 *      delivery"), or whose InSync PDF can't be loaded: a PDF is built in the
 *      browser from the note on the page, laid out like the InSync encounter
 *      printout so pss-crm's import reads it the same way. It says at the top,
 *      and in the file name, that it is not the signed InSync note.
 *   5. A client none of whose notes came from InSync also gets their last
 *      signed note, for the treatment plan's goals (only InSync's PDF has
 *      them). It's looked for in the notes on the page first; if none is
 *      there, older notes are loaded from the portal, 100 at a time, until
 *      one is found.
 */
(async () => {
  /* ===== Settings ===== */
  const VISIT_TYPE = 'Peer Support'; // visit types containing this text
  const HOW_MANY = 3;                // how many notes per patient / client
  const PORTAL_AT_ONCE = 6;          // portal: PDFs requested at the same time
  const DRAGON_SESSIONS = 3;         // Dragon: how many last sessions per client and service

  if (window.__psNotesBusy) { alert('Already downloading, please wait.'); return; }

  const onDragon = /^https:\/\/(www\.)?admindragon\.com$/i.test(location.origin);
  const onPortal = !onDragon && (/(^|\.)linksnetwork\.com$/i.test(location.hostname) || /^\/app\/peer-services/i.test(location.pathname));
  const onInSync = !onDragon && !onPortal && !!window.jQuery && /facesheet/i.test(location.pathname);
  if (!onDragon && !onPortal && !onInSync) {
    alert('Open a patient\'s Facesheet in InSync, the Serenity Ops Portal, or Dragon (admindragon.com), then click this bookmark again.');
    return;
  }
  window.__psNotesBusy = true;

  /* ===== Shared helpers ===== */
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const clean = s => (s || '').replace(/[\\/:*?"<>|]+/g, '').replace(/\s+/g, ' ').trim();
  const isPdf = buf => {
    const b = new Uint8Array(buf, 0, Math.min(4, buf.byteLength));
    return b.length === 4 && b[0] === 37 && b[1] === 80 && b[2] === 68 && b[3] === 70; // "%PDF"
  };

  // Saves go through a short queue so Chrome doesn't drop downloads fired in the same instant.
  const usedNames = {};
  let saveChain = Promise.resolve();
  function saveBlob(blob, baseName) {
    let name = clean(baseName);
    usedNames[name] = (usedNames[name] || 0) + 1;
    if (usedNames[name] > 1) name += ' (' + usedNames[name] + ')';
    saveChain = saveChain.then(async () => {
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = name + '.pdf';
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 60000);
      await sleep(250);
    });
    return saveChain;
  }

  // Two different notes should never come back as the identical file; flag it if they do.
  const hashes = {};
  async function sameAs(buf, label) {
    try {
      if (!crypto.subtle) return null;
      const h = [...new Uint8Array(await crypto.subtle.digest('SHA-256', buf))].map(x => x.toString(16).padStart(2, '0')).join('');
      if (hashes[h]) return hashes[h];
      hashes[h] = label;
    } catch (e) { /* ignore */ }
    return null;
  }

  // Run tasks with at most `size` going at once.
  async function pool(items, size, fn) {
    let i = 0;
    const worker = async () => { while (i < items.length) { const it = items[i++]; await fn(it); } };
    await Promise.all(Array.from({ length: Math.max(1, Math.min(size, items.length)) }, worker));
  }

  /* ===== On-page UI (shadow DOM so the site's styles don't interfere) ===== */
  const ui = (() => {
    const old = document.getElementById('__psNotesUI');
    if (old) old.remove();
    const host = document.createElement('div');
    host.id = '__psNotesUI';
    document.documentElement.appendChild(host);
    const root = host.attachShadow({ mode: 'open' });
    root.innerHTML = '<style>' +
      ':host{all:initial}*{box-sizing:border-box;font-family:Arial,Helvetica,sans-serif}' +
      '.panel{position:fixed;top:12px;right:12px;z-index:2147483647;background:#fff;border:2px solid #2a6ebb;border-radius:8px;' +
      'padding:10px 14px;font-size:13px;color:#222;box-shadow:0 4px 14px rgba(0,0,0,.25);max-width:420px;max-height:90vh;overflow:auto;line-height:1.45}' +
      '.hd{font-weight:bold;margin-bottom:4px;display:flex;justify-content:space-between;gap:14px}.x{cursor:pointer;color:#666}' +
      '.ok{color:#1a7f37}.bad{color:#b00}.dim{color:#888}.warn{color:#a15c00}.hd2{font-weight:bold;margin-top:6px}' +
      '.btns{display:flex;gap:8px;margin-top:8px}button{padding:6px 12px;border-radius:6px;border:1px solid #2a6ebb;font-size:13px;' +
      'cursor:pointer;background:#fff;color:#2a6ebb}button.go{background:#2a6ebb;color:#fff}' +
      '</style>';
    let logEl = null;
    const panel = title => {
      if (logEl) return;
      const p = document.createElement('div');
      p.className = 'panel';
      p.innerHTML = '<div class="hd"><span></span><span class="x" title="Close">✕</span></div><div></div>';
      p.querySelector('span').textContent = title;
      p.querySelector('.x').onclick = () => p.remove();
      logEl = p.lastChild;
      root.appendChild(p);
    };
    const line = (parent, msg, cls) => {
      const d = document.createElement('div');
      d.textContent = msg;
      if (cls) d.className = cls;
      parent.appendChild(d);
      return d;
    };
    const set = (el, msg, cls) => { el.textContent = msg; el.className = cls || ''; };
    const log = (msg, cls) => line(logEl, msg, cls);
    // A titled block whose lines stay together even when work finishes out of order.
    const group = title => {
      const g = document.createElement('div');
      logEl.appendChild(g);
      line(g, title, 'hd2');
      return { log: (msg, cls) => line(g, msg, cls) };
    };
    // A row of buttons: [{ label, primary, onClick(button) }].
    const buttons = defs => {
      const row = document.createElement('div');
      row.className = 'btns';
      defs.forEach(d => {
        const b = document.createElement('button');
        b.type = 'button';
        b.textContent = d.label;
        if (d.primary) b.className = 'go';
        b.onclick = () => d.onClick(b);
        row.appendChild(b);
      });
      logEl.appendChild(row);
      return row;
    };
    return { panel, log, set, group, buttons };
  })();

  try {
    if (onDragon) await runDragon();
    else if (onPortal) await runPortal();
    else await runInSync();
  } catch (e) {
    ui.panel(VISIT_TYPE + ' notes');
    ui.log('Error: ' + e.message, 'bad');
    console.error(e);
  } finally {
    window.__psNotesBusy = false;
  }

  /* =====================================================================
   * Dragon (admindragon.com): HCBS goals + each client's last sessions
   *
   * From any Dragon page it exports every goal; on Goals > HCBS Goals it uses
   * the filters set there. The sessions are the signed-in worker's own, read
   * the way the Provider Session List does (/teachersession/sessionlist) and
   * each note the way its View button does (/teachersession/viewsession).
   *
   * NYC4C (an Article 31 / MHOTRS agency, hcbs_agency_type 6) keeps its sessions on
   * the History screen instead (/opwdd/listhistorydata) and opens each note with
   * /dashboard/sessionconfirmeddetails; its note is the MHOTRS form. If the goals
   * can't be read, the sessions are still exported, and the other way round.
   *
   * The JSON (format 2; what was there before is unchanged):
   *   {
   *     "format": 2, "exported_at": "<ISO time>", "worker": "LAST FIRST", "agency": "UNITED COURAGE",
   *     "note_form": "hcbs" | "mhotrs",          // which note form the sessions are (also on each entry)
   *     "count": <number of goals>,
   *     "goals": [ { client, service, goal, objectives: [..], goal_id, start_date, end_date, adl_goal,
   *                  during_school_hours, modality, provider_assigned_goal, valued_outcomes, agency, record_id } ],
   *     "sessions_per_service": 3,
   *     "sessions": [ {
   *         client: "LAST FIRST", client_dob: "YYYY-MM-DD" | null, service: "PREVOC", agency: "UNITED COURAGE",
   *         session_date: "YYYY-MM-DD", start_time: "HH:mm", end_time: "HH:mm", duration_minutes: 90,
   *         approved: true,                        // the note is approved in Dragon (false: confirmed, not approved yet)
   *         goals: [ { goal, objectives: [..], goal_id } ],   // the goal(s) ticked on the note, with the objectives ticked
   *         location: "Home" | "Community", community_location: "Library" | null,
   *         address: "<street address>" | null,    // only for a session away from home
   *         interventions: ["Encouragement"], intervention_other: "" ,
   *         progress: "MILD IMPROVEMENT",
   *         staff_action: "...", response: "...",  // the note's two texts, as Dragon saved them
   *         type_of_contact: "In Person", worked_with: "Individual", plan_of_action: ["Continue with current plan"],
   *         session_id: "<Dragon's id of the session>"
   *     } ],                                       // newest first within each client and service
   *     "sessions_problems": [ "<what could not be read, in a sentence>" ]
   *   }
   *
   * A NYC4C (note_form "mhotrs") session has the same client, client_dob (null: not on its
   * screens), service, agency, session_date, start_time, end_time, duration_minutes,
   * approved, location, address and session_id as above, and instead of the HCBS note:
   *     goals: [ { goal, objectives: [], long_term_goal, category, goal_id } ],   // the goal(s) on the note
   *     location: "HOME" | "COMMUNITY" | ...,      // "Where did the session take place?"
   *     address: "<street address>" | null,        // only for a session away from home
   *     delivery_location: "OFFSITE", delivery_type: "", language: "Yiddish",
   *     focus_of_session: ["..."], focus_of_session_other: "",
   *     interventions: ["..."], intervention_other: "",          // "Interventions/Methods Provided"
   *     response_toward_intervention: "", progress: "Minimal progress",
   *     continued_treatment_required: "", continued_treatment_required_other: "",
   *     plan: "Continue weekly services ...", plan_other: "",
   *     session_summary: "...", progress_comment: "...", plan_comment: "..."   // the note's three texts
   * ===================================================================== */
  async function runDragon() {
    const BASE = location.origin;
    ui.panel('Dragon export');
    const goalsLine = ui.log('Goals: reading…');

    // On the HCBS Goals page, use its agency and current filters.
    // Anywhere else (e.g. the dashboard), load that page in the background to get the agency.
    let doc = document;
    // (The dashboard has its own empty #agency_id inside a popup, so check the address too.)
    const pageAgency = document.querySelector('input#agency_id');
    const onGoalsPage = /^\/goal\/hcbs-goals\/?$/.test(location.pathname) && !!(pageAgency && pageAgency.value);
    // If the goals can't be read, the sessions are still exported (goalsProblem says why).
    let goalsProblem = '';
    if (!onGoalsPage) {
      try {
        const r = await fetch(`${BASE}/goal/hcbs-goals`, { credentials: 'same-origin' });
        if (/\/login/i.test(r.url)) { ui.set(goalsLine, 'You are not signed in to Dragon. Sign in, then click the bookmark again.', 'bad'); return; }
        if (!r.ok) throw new Error();
        doc = new DOMParser().parseFromString(await r.text(), 'text/html');
      } catch (e) { goalsProblem = 'the HCBS Goals page did not open'; }
    }
    // Filters only apply when run from the goals page itself; elsewhere export everything.
    const val = sel => { if (!onGoalsPage && sel !== 'input#agency_id') return ''; const el = doc.querySelector(sel); return el ? (el.value || '') : ''; };
    const csrf = (document.querySelector('meta[name="csrf-token"]') || doc.querySelector('meta[name="csrf-token"]') || {}).content || '';
    // The agency, from the goals page; else from this page's own forms (NYC4C's screens have it there).
    const pageAgencyId = () => {
      const el = [...document.querySelectorAll('input[name="agency_id"]')].find(x => x.value);
      return el ? el.value : '';
    };
    const agencyId = val('input#agency_id') || pageAgencyId();
    if (!agencyId && !goalsProblem) goalsProblem = 'your agency could not be found on the HCBS Goals page';

    const strip = s => {
      if (s == null) return '';
      const d = document.createElement('div'); d.innerHTML = String(s);
      return (d.textContent || '').replace(/\s+/g, ' ').trim();
    };
    const unesc = s => { const t = document.createElement('textarea'); t.innerHTML = String(s || ''); return t.value; };

    // ---- shared by both kinds of session list
    const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
    const pad = x => String(x).padStart(2, '0');
    const isoDay = v => {      // "01-Jan-2026", "December 2, 2026", "12/02/2026" or "2026-01-01" -> "2026-01-01"
      const t = String(v || '').trim();
      let m = /^(\d{4})-(\d{2})-(\d{2})/.exec(t);
      if (m) return `${m[1]}-${m[2]}-${m[3]}`;
      m = /^(\d{1,2})-([A-Za-z]{3})[A-Za-z]*-(\d{4})$/.exec(t);
      if (m && MONTHS[m[2].toLowerCase()]) return `${m[3]}-${pad(MONTHS[m[2].toLowerCase()])}-${pad(m[1])}`;
      m = /^([A-Za-z]{3})[A-Za-z]*\.?\s+(\d{1,2}),?\s+(\d{4})$/.exec(t);
      if (m && MONTHS[m[1].toLowerCase()]) return `${m[3]}-${pad(MONTHS[m[1].toLowerCase()])}-${pad(m[2])}`;
      m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(t);
      return m ? `${m[3]}-${pad(m[1])}-${pad(m[2])}` : '';
    };
    const hhmm = v => {        // "03:45 PM" -> "15:45"
      const m = /^(\d{1,2}):(\d{2})\s*([AP]M)?$/i.exec(String(v || '').trim());
      if (!m) return '';
      let h = +m[1] % 12;
      if (!m[3]) h = +m[1]; else if (/pm/i.test(m[3])) h += 12;
      return h < 24 && +m[2] < 60 ? `${pad(h)}:${m[2]}` : '';
    };
    const now = new Date();
    const today = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
    const plain = v => {       // a note's text: plain, its paragraphs kept
      let t = v == null ? '' : String(v);
      if (/<[a-z!\/]|&[a-z#0-9]+;/i.test(t)) {
        const d = document.createElement('div');
        d.innerHTML = t.replace(/<br\s*\/?>/gi, '\n');
        t = d.textContent || '';
      }
      return t.replace(/\r\n?/g, '\n').split('\n').map(x => x.replace(/[ \t\u00a0]+/g, ' ').trim()).join('\n').replace(/\n{3,}/g, '\n\n').trim();
    };
    const parsed = v => { if (typeof v !== 'string') return v || null; try { return JSON.parse(v); } catch (e) { return null; } };

    const cols = ['agency_name|a.agency_name|true|true', 'student_name|s.student_name|true|true',
      'hcode_description|h.description|true|true', 'goal_id|goal_id|true|true',
      'during_school_hours|during_school_hours|true|true', 'adl_goal|adl_goal|true|true',
      'valued_outcomes|student_hcbs_goals.valued_outcomes|false|false',
      'provider_assigned_goal|student_hcbs_goals.provider_assigned_goal|false|false',
      'description|student_hcbs_goals.description|true|false', 'start_date|start_date|true|true',
      'end_date|end_date|true|true', 'action|action|true|true'];

    const headers = { 'X-CSRF-TOKEN': csrf, 'X-Requested-With': 'XMLHttpRequest', 'Accept': 'application/json' };
    const PAGE = 500;
    let rows = [], start = 0, total = agencyId ? Infinity : 0, draw = 1;

    try {
      try {
        while (start < total) {
          const p = new URLSearchParams();
          p.set('draw', draw++);
          cols.forEach((c, i) => {
            const [data, name, searchable, orderable] = c.split('|');
            p.set(`columns[${i}][data]`, data); p.set(`columns[${i}][name]`, name);
            p.set(`columns[${i}][searchable]`, searchable); p.set(`columns[${i}][orderable]`, orderable);
            p.set(`columns[${i}][search][value]`, ''); p.set(`columns[${i}][search][regex]`, 'false');
          });
          p.set('order[0][column]', '9'); p.set('order[0][dir]', 'desc');
          p.set('start', start); p.set('length', PAGE);
          p.set('search[value]', ''); p.set('search[regex]', 'false');
          p.set('agency_id', agencyId);
          p.set('student_id', val('#student'));
          p.set('hcbs_hcode_id', val('#hcbs_hcode_filter'));
          p.set('supervisor_filter', val('#supervisor_filter'));
          const cur = onGoalsPage && document.querySelector('#show_current_goals');
          p.set('show_current_goals', cur && cur.checked ? 1 : 0);

          const r = await fetch(`${BASE}/goal/hcbsgoalsdata?${p}`, { headers, credentials: 'same-origin' });
          if (!r.ok) throw new Error(`Goals request failed (HTTP ${r.status}). Are you still logged in?`);
          const j = await r.json();
          const batch = j.data || [];
          rows = rows.concat(batch);
          total = Number(j.recordsFiltered ?? j.recordsTotal ?? rows.length);
          if (!batch.length) break;
          start += batch.length;
        }
      } catch (e) {
        goalsProblem = e.message;
        rows = [];
      }

      // Objectives normally come embedded in each goal's "activity" field.
      // If one doesn't parse, fall back to the per-goal objectives request.
      const fetchObjectives = async row => {
        const m = /id="([^"]+)"/.exec(row.action || '');
        if (!m) return [];
        const body = new URLSearchParams({ id: unesc(m[1]), _token: csrf });
        const r = await fetch(`${BASE}/goal/gethcbsgoalobjectives`, {
          method: 'POST', credentials: 'same-origin',
          headers: { ...headers, 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8' }, body
        });
        if (!r.ok) return [];
        const j = await r.json();
        return (j.activity_arr || []).map(strip);
      };

      let fallbacks = 0;
      const goals = await Promise.all(rows.map(async row => {
        let objectives = null;
        try {
          const parsed = JSON.parse(unesc(row.activity));
          if (Array.isArray(parsed)) objectives = parsed.map(strip).filter(Boolean);
        } catch (e) { /* fall through */ }
        if (!objectives) { fallbacks++; objectives = await fetchObjectives(row); }
        return {
          client: strip(row.student_name),
          service: strip(row.hcode_description),
          goal: strip(row.description),
          objectives,
          goal_id: row.goal_id ?? null,
          start_date: row.start_date ?? null,
          end_date: row.end_date ?? null,
          adl_goal: strip(row.adl_goal),
          during_school_hours: strip(row.during_school_hours),
          modality: row.goal_modality ? strip(row.goal_modality.modality) : null,
          provider_assigned_goal: strip(row.provider_assigned_goal) || null,
          valued_outcomes: strip(row.valued_outcomes) || null,
          agency: strip(row.agency_name),
          record_id: row.id ?? null
        };
      }));

      const nObj = goals.reduce((n, g) => n + g.objectives.length, 0);
      if (goalsProblem) ui.set(goalsLine, `Goals: not read (${goalsProblem}).`, 'bad');
      else ui.set(goalsLine, `Goals: ${goals.length} goals, ${nObj} objectives ✔` +
        (fallbacks ? ` (${fallbacks} needed a separate objectives lookup)` : ''), 'ok');

      // ---- the last sessions of each client's each service, with their notes
      const sessLine = ui.log('Sessions: reading the list…');
      const agencyName = (goals.find(g => g.agency) || {}).agency || '';
      let sessions = [], sessionProblems = [], noteForm = '', sessionsWorker = '', sessionsAgency = '';
      if (goalsProblem) sessionProblems.push('The goals could not be read: ' + goalsProblem + '.');
      try {
        const got = await lastSessions(sessLine, agencyName);
        sessions = got.sessions;
        sessionProblems = sessionProblems.concat(got.problems);
        noteForm = got.form;
        sessionsWorker = got.worker || '';
        sessionsAgency = got.agency || '';
        const groups = new Set(sessions.map(x => x.client + '|' + x.service)).size;
        ui.set(sessLine, `Sessions: ${sessions.length} notes (the last ${DRAGON_SESSIONS} or fewer of ${groups} client-service` +
          `${groups === 1 ? '' : 's'}) ✔`, sessions.length ? 'ok' : 'warn');
      } catch (e) {
        console.error(e);
        sessionProblems.push('The sessions could not be read: ' + e.message + '.');
        ui.set(sessLine, 'Sessions: not read (' + e.message + ').' + (goals.length ? ' The goals are still exported.' : ''), 'bad');
      }
      sessionProblems.filter(m => !/^The (goals|sessions) could not be read/.test(m)).forEach(m => ui.log(m, 'warn'));
      if (!goals.length && !sessions.length) { ui.log('Nothing to copy.', 'bad'); return; }

      // The worker signed in, as Dragon shows them: the top bar (HCBS screens) or the profile corner (NYC4C's).
      const who = document.querySelector('.dragon-topbar-username') || doc.querySelector('.dragon-topbar-username');
      const prof = document.querySelector('.profile-name');
      const worker = (who ? clean(who.getAttribute('title') || who.textContent) : '') || (prof ? clean(prof.textContent) : '') || sessionsWorker;
      const out = {
        format: 2, exported_at: new Date().toISOString(), worker: worker, agency: agencyName || sessionsAgency,
        note_form: noteForm || 'hcbs',
        count: goals.length, goals,
        sessions_per_service: DRAGON_SESSIONS, sessions, sessions_problems: sessionProblems
      };
      const json = JSON.stringify(out, null, 2);

      // Copy to the clipboard (to paste into pss-crm). A click on "Copy" always works;
      // the automatic copy can be refused when the page doesn't have the focus.
      const copy = async () => {
        try { await navigator.clipboard.writeText(json); return true; } catch (e) { /* try the older way */ }
        try {
          const t = document.createElement('textarea');
          t.value = json;
          t.style.cssText = 'position:fixed;top:0;left:0;opacity:0';
          document.body.appendChild(t);
          t.select();
          const ok = document.execCommand('copy');
          t.remove();
          return ok;
        } catch (e) { return false; }
      };
      const done = 'Copied to the clipboard \u2714 Paste it into pss-crm.';
      const copied = await copy();
      const copyLine = ui.log(copied ? done : 'Not copied yet: click Copy.', copied ? 'ok' : 'warn');
      ui.buttons([
        { label: copied ? 'Copy again' : 'Copy', primary: !copied, onClick: async () => {
          const ok = await copy();
          ui.set(copyLine, ok ? done : 'The copy was refused. Click Copy again.', ok ? 'ok' : 'bad');
        } }
      ]);
    } catch (err) {
      ui.log('The export failed: ' + err.message, 'bad');
    }

    // The signed-in worker's last DRAGON_SESSIONS confirmed sessions for each client and service.
    // HCBS agencies (United Courage, Rayim) keep them in the Provider Session List; Article 31
    // agencies (NYC4C: MHOTRS) in the History screen, with another note form.
    async function lastSessions(line, agencyName) {
      const typeHere = (document.querySelector('#hcbs_agency_type') || {}).value;
      if (/^\/mhotrs\//i.test(location.pathname) || typeHere === '6') return mhotrsSessions(line, agencyName);
      let hcbs = null, hcbsError = null;
      try { hcbs = await hcbsSessions(line, agencyName); } catch (e) { hcbsError = e; }
      if (hcbs && hcbs.sessions.length) return hcbs;
      // Nothing there: an MHOTRS sign-in clicked from another screen?
      try {
        const m = await mhotrsSessions(line, agencyName);
        if (m.sessions.length || !hcbs) return m;
      } catch (e) { /* not an MHOTRS sign-in */ }
      if (hcbs) return hcbs;
      throw hcbsError;
    }

    // ---- NYC4C (Article 31 / MHOTRS): the History screen, and the note its View opens
    async function mhotrsSessions(line, agencyName) {
      const problems = [];
      const tidOf = d => {
        const input = d.querySelector('input#session_teacher_id');
        const bell = d.querySelector('#showNotifications[data-tid]');
        return (input && input.value) || (bell && bell.getAttribute('data-tid')) || '';
      };
      let hdoc = document;
      if (!tidOf(document)) {
        const r = await fetch(`${BASE}/mhotrs/history`, { credentials: 'same-origin' });
        if (!r.ok || /\/login/i.test(r.url) || !/\/mhotrs\//i.test(r.url)) throw new Error('the History screen did not open');
        hdoc = new DOMParser().parseFromString(await r.text(), 'text/html');
      }
      const teacherId = tidOf(hdoc);
      if (!teacherId) throw new Error('no worker was found on the History screen');
      const token = csrf || ((hdoc.querySelector('meta[name="csrf-token"]') || {}).content || '');
      const hdrs = { ...headers, 'X-CSRF-TOKEN': token };
      const prof = hdoc.querySelector('.profile-name');

      // The History list, newest first (as its table asks for it).
      const hcols = ['service_name|hh.description', 'student_name|sd.student_name', 'session_date|session_date',
        'session_times|session_timein', 'total_hours|session_duration', 'status|status', 'action|action'];
      const all = [];
      let from = 0, total = Infinity, n = 1;
      while (from < total && from < 5000) {
        const p = new URLSearchParams();
        p.set('draw', n++);
        hcols.forEach((c, i) => {
          const [data, name] = c.split('|');
          p.set(`columns[${i}][data]`, data); p.set(`columns[${i}][name]`, name);
          p.set(`columns[${i}][searchable]`, 'true'); p.set(`columns[${i}][orderable]`, i === 2 || i === 3 ? 'true' : 'false');
          p.set(`columns[${i}][search][value]`, ''); p.set(`columns[${i}][search][regex]`, 'false');
        });
        p.set('order[0][column]', '2'); p.set('order[0][dir]', 'desc');
        p.set('order[1][column]', '3'); p.set('order[1][dir]', 'desc');
        p.set('start', from); p.set('length', 200);
        ['search', 'service', 'student'].forEach(k => p.set(k, ''));
        p.set('teacher', teacherId);
        p.set('select_status', ''); p.set('session_get_all', '0'); p.set('note_status', '');
        p.set('own_only', '0'); p.set('others_only', '0');
        const r = await fetch(`${BASE}/opwdd/listhistorydata?${p}`, { headers: hdrs, credentials: 'same-origin' });
        if (/\/login/i.test(r.url)) throw new Error('you are no longer signed in to Dragon');
        if (!r.ok) throw new Error(`the History list failed (HTTP ${r.status})`);
        const j = await r.json();
        const batch = j.data || [];
        all.push(...batch);
        total = Number(j.recordsFiltered ?? j.recordsTotal ?? all.length);
        if (!batch.length) break;
        from += batch.length;
        ui.set(line, `Sessions: reading the History list\u2026 ${all.length} of ${total}`);
      }

      // Confirmed sessions up to today, not rejected, newest first, by client and service.
      const groups = new Map(), seenRows = new Set();
      all.forEach(row => {
        const day = isoDay(row.session_date);
        const key = `${row.session}|${row.session_student_id}`;
        if (+row.is_confirmed !== 1 || !day || day > today || !row.session || !row.session_student_id || seenRows.has(key) ||
          /reject|declin|delet|void|cancel/i.test(strip(row.status))) return;
        seenRows.add(key);
        const g = `${row.session_student_id}|${row.hcbs_hcode_id}`;
        if (!groups.has(g)) groups.set(g, []);
        groups.get(g).push({ row, day, start: hhmm(row.session_timein) });
      });
      groups.forEach(l => l.sort((a, b) => b.day.localeCompare(a.day) || b.start.localeCompare(a.start)));

      const titles = v => (Array.isArray(v) ? v : v ? [v] : []).map(strip).filter(Boolean);
      // One session's note, as the History screen's View opens it.
      const noteOf = async item => {
        const row = item.row, sid = row.session_student_id;
        const r = await fetch(`${BASE}/dashboard/sessionconfirmeddetails`, {
          method: 'POST', credentials: 'same-origin',
          headers: { ...hdrs, 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8' },
          body: new URLSearchParams({ session: row.session })
        });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const j = await r.json();
        if (!j || +j.key !== 1) throw new Error('not opened');
        const sd = j.session_data || {}, conf = j.session_confirmed || {};
        if (+conf.is_rejected === 1 || +conf.save_as_draft === 1) return null;
        const a = (j.session_notes_article || {})[sid];
        if (!a || typeof a !== 'object') return null;
        const sn = (j.session_notes || {})[sid] || {};
        const st = (j.session_students || []).find(x => x.session_student_id === sid) || {};
        const where = strip(Array.isArray(conf.where_took_place) ? conf.where_took_place.join(', ') : conf.where_took_place);
        const away = !!where && !/^home$/i.test(where);
        const minutes = Number(sd.session_duration);
        return {
          note_form: 'mhotrs',
          client: strip(st.session_student_name || (st.student || {}).student_name || row.student_name),
          client_dob: null,
          service: strip((sd.hcbs_hcodes || {}).description || row.service_name),
          agency: strip((j.agencyData || {}).agency_name) || agencyName,
          session_date: isoDay(sd.session_date) || item.day,
          start_time: hhmm(sd.session_timein) || item.start,
          end_time: hhmm(sd.session_timeout) || hhmm(row.session_timeout),
          duration_minutes: Number.isFinite(minutes) && minutes > 0 ? minutes : null,
          approved: +(st.notes_approved ?? sd.notes_approved ?? row.notes_approved) === 1,
          goals: (j.session_goals || []).filter(g => !g.student_id || g.student_id === sid).map(g => ({
            goal: strip(g.description),
            objectives: [],
            long_term_goal: strip(g.provider_assigned_goal) || null,
            category: strip(g.valued_outcomes) || null,
            goal_id: g.id ?? null
          })),
          location: where,
          address: away ? (strip(conf.took_place_other) || null) : null,
          delivery_location: strip(sn.service_location || conf.service_location),
          delivery_type: strip(sn.delivery_type || conf.delivery_type),
          language: strip(a.language_title),
          focus_of_session: titles(a.focus_of_session_title),
          focus_of_session_other: strip(a.focus_of_session_other),
          interventions: titles(a.interventions_provided_title),
          intervention_other: strip(a.interventions_provided_other),
          response_toward_intervention: strip(a.response_toward_intervention_title),
          progress: strip(a.progress_made_towards_goals_title),
          continued_treatment_required: strip(a.continued_treatment_required_title),
          continued_treatment_required_other: strip(a.continued_treatment_required_other),
          plan: strip(a.plan_title),
          plan_other: strip(a.plan_other),
          session_summary: plain(a.session_summary),
          progress_comment: plain(a.progress_comment),
          plan_comment: plain(a.plan_comment),
          session_id: row.session
        };
      };

      const lists = [...groups.values()];
      let done = 0;
      const out = new Map();
      await pool(lists, 4, async list => {
        const got = [];
        let failed = 0, tried = 0;
        for (const item of list) {
          if (got.length >= DRAGON_SESSIONS || failed >= 3 || tried >= DRAGON_SESSIONS + 5) break;
          tried++;
          try {
            const note = await noteOf(item);
            if (note && (note.session_summary || note.progress_comment)) { got.push(note); done++; ui.set(line, `Sessions: ${done} notes read\u2026`); }
          } catch (e) { failed++; }
        }
        if (failed) problems.push(`${strip(list[0].row.student_name)}, ${strip(list[0].row.service_name)}: ${failed} session note${failed === 1 ? '' : 's'} could not be opened.`);
        out.set(list, got);
      });
      const sessions = [].concat(...lists.map(l => out.get(l) || []));
      sessions.sort((x, y) => x.client.localeCompare(y.client) || x.service.localeCompare(y.service) ||
        y.session_date.localeCompare(x.session_date) || y.start_time.localeCompare(x.start_time));
      const agency = (sessions.find(x => x.agency) || {}).agency || '';
      return { sessions, problems, form: 'mhotrs', worker: prof ? clean(prof.textContent) : strip((all[0] || {}).teacher_name), agency };
    }

    // ---- United Courage, Rayim (HCBS): the Provider Session List, and the note its View button opens
    async function hcbsSessions(line, agencyName) {
      const problems = [];
      const postForm = async (path, data) => {
        const r = await fetch(BASE + path, {
          method: 'POST', credentials: 'same-origin',
          headers: { ...headers, 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8' },
          body: new URLSearchParams(data)
        });
        if (!r.ok) throw new Error(`${path} failed (HTTP ${r.status})`);
        return r.json();
      };

      // The worker and the agency, as the Provider Session List page has them.
      let sdoc = document;
      const onListPage = /^\/teachersession\/listteachersession\/?$/.test(location.pathname) &&
        !!(document.querySelector('input#select_teacher') || {}).value;
      if (!onListPage) {
        const r = await fetch(`${BASE}/teachersession/listteachersession`, { credentials: 'same-origin' });
        if (!r.ok || /\/login/i.test(r.url)) throw new Error('the session list did not open');
        sdoc = new DOMParser().parseFromString(await r.text(), 'text/html');
      }
      const hidden = sel => ((sdoc.querySelector(sel) || {}).value || '');
      const teacherId = hidden('input#select_teacher');
      const listAgencyId = hidden('input#select_agency') || agencyId;
      if (!teacherId) throw new Error('this sign-in is not a worker\'s own, so it has no session list of its own');

      // The worker's clients (for a date of birth to check the name by, and to know when to look a year back).
      const dob = {}, clientIds = [];
      try {
        const j = await postForm('/teachersession/getstudentbyteacher', { teacher_id: teacherId, agency_id: listAgencyId, show_all_student: 0 });
        (j.student || []).forEach(st => {
          clientIds.push(st.student_id);
          dob[st.student_id] = /^\d{4}-\d{2}-\d{2}$/.test(st.student_dob || '') ? st.student_dob : null;
        });
      } catch (e) { /* the sessions still export, without dates of birth */ }

      // A year of the session list, as its table asks for it.
      const scols = ['teacher_name|td.teacher_name|true|true', 'student_name|sd.student_name|true|true',
        'session_timein|session_timein|true|true', 'session_timeout||true|true',
        'evv_clockout_time|evv_clockout_time|true|false', 'mandate|mandate|false|false',
        'session_groupsize|session_groupsize|true|true', 'session_duration|session_duration|true|true',
        'session_date|session_date|true|true', 'location|location|false|true', 'session_type|session_type|true|true',
        'visit_code|visit_code|false|false', 'session_notes|session_notes|true|false',
        'date_submitted|sts.date_submitted|false|true', 'session_index|sts.id|true|false',
        'send_to_payroll|sts.send_to_payroll|false|false', 'is_approve|sts.is_approve|false|false',
        'emedny_sent|es.id|false|false', 'action|action|true|false'];
      const listYear = async year => {
        let all = [], from = 0, total = Infinity, n = 1;
        while (from < total) {
          const p = new URLSearchParams();
          p.set('draw', n++);
          scols.forEach((c, i) => {
            const [data, name, searchable, orderable] = c.split('|');
            p.set(`columns[${i}][data]`, data); p.set(`columns[${i}][name]`, name);
            p.set(`columns[${i}][searchable]`, searchable); p.set(`columns[${i}][orderable]`, orderable);
            p.set(`columns[${i}][search][value]`, ''); p.set(`columns[${i}][search][regex]`, 'false');
          });
          p.set('order[0][column]', '8'); p.set('order[0][dir]', 'desc');
          p.set('start', from); p.set('length', 500);
          p.set('search[value]', ''); p.set('search[regex]', 'false');
          p.set('agency_id', listAgencyId); p.set('teacher_id', teacherId);
          ['assignment_supervisor', 'student_id'].forEach(k => p.set(k, ''));
          p.set('year', year);
          ['month', 'session_date', 'session_group_size', 'from_approval_date', 'to_approval_date', 'from_session_date',
            'to_session_date', 'program_type', 'billable_days', 'filter_is_approve', 'sent_to_sesis_filter',
            'overage_filter', 'index_search'].forEach(k => p.set(k, ''));
          const r = await fetch(`${BASE}/teachersession/sessionlist?${p}`, { headers, credentials: 'same-origin' });
          if (!r.ok) throw new Error(`the session list failed (HTTP ${r.status})`);
          const j = await r.json();
          const batch = j.data || [];
          all = all.concat(batch);
          total = Number(j.recordsFiltered ?? j.recordsTotal ?? all.length);
          if (!batch.length) break;
          from += batch.length;
        }
        return all;
      };

      // Confirmed sessions (a note was filed), up to today, newest first, by client and service.
      const groups = new Map(), seenRows = new Set();
      const take = rows => rows.forEach(row => {
        const day = isoDay(row.session_date);
        const key = `${row.session}|${row.session_student_id}`;
        if (+row.is_confirmed !== 1 || !day || day > today || !row.session || !row.session_student_id || seenRows.has(key)) return;
        seenRows.add(key);
        const g = `${row.session_student_id}|${row.hcbs_hcode_id}`;
        if (!groups.has(g)) groups.set(g, []);
        groups.get(g).push({ row, day, start: hhmm(row.session_timein) });
      });
      const year = now.getFullYear();
      take(await listYear(year));
      const short = () => [...groups.values()].some(l => l.length < DRAGON_SESSIONS) || !groups.size ||
        clientIds.some(id => ![...groups.keys()].some(k => k.startsWith(id + '|')));
      if (short()) {
        ui.set(line, 'Sessions: reading last year’s list too…');
        try { take(await listYear(year - 1)); } catch (e) { problems.push('Last year’s sessions could not be read, so a service may have fewer than ' + DRAGON_SESSIONS + '.'); }
      }
      groups.forEach(l => l.sort((a, b) => b.day.localeCompare(a.day) || b.start.localeCompare(a.start)));

      // One session's note, as its View button loads it.
      const noteOf = async item => {
        const row = item.row, sid = row.session_student_id;
        const j = await postForm('/teachersession/viewsession', { session: row.session, student_id: sid });
        const sd = j.session_details || {}, S = j.sessionsData || {}, conf = S.session_confirmed || {};
        const sn = (S.session_notes || {})[sid];
        if (!sn) return null;
        const ticked = parsed(conf.goals_objectives) || {};
        const noteGoals = (sd.goals_selected || [])
          .filter(g => !g.student_id || g.student_id === sid)
          .map(g => ({
            goal: strip(g.description),
            objectives: (Array.isArray(ticked[g.id]) ? ticked[g.id] : []).map(strip).filter(Boolean),
            goal_id: g.id ?? null
          }));
        const place = strip(sn.service_location);
        const away = !!place && !/^home$/i.test(place);
        const community = typeof sn.community_location === 'string' ? strip(sn.community_location) : '';
        const minutes = Number((S.session_data || {}).session_duration);
        return {
          note_form: 'hcbs',
          client: strip(row.student_name || sd.student_name),
          client_dob: dob[sid] || null,
          service: strip(sd.hcode_name || ((S.session_data || {}).hcbs_hcodes || {}).description || String(row.session_type || '').split('/').pop()),
          agency: agencyName,
          session_date: isoDay(sd.session_date) || item.day,
          start_time: hhmm(sd.session_timein) || item.start,
          end_time: hhmm(sd.session_timeout) || hhmm(row.session_timeout),
          duration_minutes: Number.isFinite(minutes) && minutes > 0 ? minutes : null,
          approved: +(sd.notes_approved ?? row.notes_approved) === 1,
          goals: noteGoals,
          location: place,
          community_location: away && community ? community : null,
          address: away ? (strip(conf.session_address_other || sd.session_address_other) || null) : null,
          interventions: strip(sn.intervention_method).split(/\s*,\s*/).filter(Boolean),
          intervention_other: strip(sn.intervention_other),
          progress: strip(sn.moderator_name),
          staff_action: plain(sn.staff_action || sn.activity),
          response: plain(sn.client_response),
          type_of_contact: strip(sn.type_of_contact),
          worked_with: strip(sn.worked_with),
          plan_of_action: (Array.isArray(sn.plan_of_action) ? sn.plan_of_action : []).map(strip).filter(Boolean),
          session_id: row.session
        };
      };

      // For each client and service: its newest sessions, until DRAGON_SESSIONS notes are read.
      const lists = [...groups.values()];
      let done = 0;
      const out = new Map();
      await pool(lists, 4, async list => {
        const got = [];
        let failed = 0, tried = 0;
        for (const item of list) {
          if (got.length >= DRAGON_SESSIONS || failed >= 3 || tried >= DRAGON_SESSIONS + 5) break;
          tried++;
          try {
            const note = await noteOf(item);
            if (note && (note.staff_action || note.response)) { got.push(note); done++; ui.set(line, `Sessions: ${done} notes read…`); }
          } catch (e) { failed++; }
        }
        if (failed) problems.push(`${strip(list[0].row.student_name)}, ${String(list[0].row.session_type || '').split('/').pop()}: ${failed} session note${failed === 1 ? '' : 's'} could not be opened.`);
        out.set(list, got);
      });
      const sessions = [].concat(...lists.map(l => out.get(l) || []));
      sessions.sort((a, b) => a.client.localeCompare(b.client) || a.service.localeCompare(b.service) ||
        b.session_date.localeCompare(a.session_date) || b.start_time.localeCompare(a.start_time));
      return { sessions, problems, form: 'hcbs' };
    }
  }

  /* =====================================================================
   * Serenity Ops Portal
   * ===================================================================== */
  async function runPortal() {
    ui.panel('InSync notes');
    const t0 = Date.now();
    const wanted = VISIT_TYPE.toLowerCase();

    // React keeps each component's data on its DOM node; read it from there.
    const fiberOf = el => { const k = el && Object.keys(el).find(x => x.startsWith('__reactFiber$')); return k ? el[k] : null; };
    const isNote = o => o && typeof o === 'object' && typeof o.id === 'string' && 'sessionDate' in o && 'canViewInSyncPdf' in o;
    const findInSubtree = (el, test) => {
      const f0 = fiberOf(el);
      const q = f0 ? [f0] : [];
      for (let n = 0; q.length && n < 4000; n++) {
        const f = q.shift();
        const pr = f.memoizedProps;
        if (pr && typeof pr === 'object') for (const k in pr) if (test(pr[k])) return pr[k];
        if (f.child) q.push(f.child);
        if (f !== f0 && f.sibling) q.push(f.sibling);
      }
      return null;
    };

    // 1. client cards that say "Reporting available"
    const clients = [];
    document.querySelectorAll('article').forEach(card => {
      const badge = [...card.querySelectorAll('span')].find(sp => /^\s*reporting available\s*$/i.test(sp.textContent));
      const h = card.querySelector('h3');
      if (!badge || !h) return;
      let row = null;
      for (let f = fiberOf(card), i = 0; f && i < 6 && !row; f = f.return, i++) {
        const pr = f.memoizedProps;
        if (pr && pr.row && pr.row.client) row = pr.row;
      }
      clients.push({ id: row ? row.client.id : null, name: clean(h.textContent) });
    });
    if (!clients.length) {
      const any = document.querySelectorAll('article h3').length;
      ui.log(any ? 'No client says "Reporting available".' : 'Open the Peer Report page first, then click the bookmark.', 'bad');
      return;
    }

    // 2. session notes already loaded on the page (list + table show the same notes)
    const notes = [], seen = {}, shownStatus = new Map();
    document.querySelectorAll('ul[aria-label="Session notes"] > li, table tbody tr').forEach(el => {
      const n = findInSubtree(el, isNote);
      if (n && !seen[n.id]) { seen[n.id] = 1; notes.push(n); }
      // The InSync status as the row shows it ("Not Started"), for the built PDF's banner.
      const label = [...el.querySelectorAll('p')].find(x => /^\s*InSync Status\s*$/i.test(x.textContent));
      const shown = label && label.nextElementSibling && label.nextElementSibling.querySelector('span');
      if (n && shown && shown.textContent.trim() && !shownStatus.has(n.id)) shownStatus.set(n.id, shown.textContent.trim());
    });
    if (!notes.length) { ui.log('No session notes found on the page.', 'bad'); return; }
    notes.sort((a, b) =>
      (b.sessionDate || '').localeCompare(a.sessionDate || '') || (b.sessionStartMinutes || 0) - (a.sessionStartMinutes || 0));
    ui.log(clients.length + ' client' + (clients.length === 1 ? '' : 's') + ' with reporting available, ' +
      notes.length + ' notes loaded on the page. Getting the PDFs (the ones from InSync take about 20 seconds)…', 'dim');

    const cur = new URLSearchParams(location.search);
    const pdfParams = new URLSearchParams();
    ['viewAsPeerId', 'asRole'].forEach(k => { if (cur.get(k)) pdfParams.set(k, cur.get(k)); });

    // 3. per client: the newest HOW_MANY notes
    const isClients = (c, n) =>
      (c.id ? n.peerServiceClientId === c.id : clean(n.clientName).toLowerCase() === c.name.toLowerCase()) &&
      (n.derivedEncounterTypeLabel || 'Peer Support').toLowerCase().includes(wanted);
    const plans = clients.map(c => ({
      c: c,
      g: ui.group(c.name),
      got: 0,
      fromInSync: 0,
      built: 0,
      goals: null,
      retry: [],
      queue: notes.filter(n => isClients(c, n))
    }));
    const nextNote = p => p.queue.shift() || null;

    // Progress per note, kept apart from the page's own note objects.
    const st = new Map();
    const stOf = n => { if (!st.has(n.id)) st.set(n.id, {}); return st.get(n.id); };

    // The signed InSync PDF of a note: { buf } or { msg, final } (final: no use trying again).
    async function fetchInSync(n) {
      let r;
      try {
        r = await fetch('/api/peer-services/insync-note-pdf' + (pdfParams.toString() ? '?' + pdfParams : ''), {
          method: 'POST', cache: 'no-store', credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ sessionNoteId: n.id })
        });
      } catch (e) {
        return { msg: 'network error', final: false };
      }
      const ct = (r.headers.get('content-type') || '').toLowerCase();
      if (!r.ok || ct.indexOf('application/pdf') < 0) {
        let code = '';
        try { const j = await r.json(); code = (j && (j.code || j.error)) || ''; } catch (e) { /* ignore */ }
        return { msg: portalPdfError(r.status, code), final: r.status === 401 || r.status === 403 || r.status === 404 ||
          code === 'insync_note_unavailable' || code === 'insync_note_context_changed' };
      }
      const buf = await r.arrayBuffer();
      return isPdf(buf) ? { buf: buf } : { msg: 'InSync did not return a readable PDF', final: false };
    }
    async function saveInSync(p, n, buf, line, prefix) {
      const when = usDate(n.sessionDate);
      const dup = await sameAs(buf, p.c.name + ' ' + when);
      saveBlob(new Blob([buf], { type: 'application/pdf' }), p.c.name + ' - ' + VISIT_TYPE + ' - ' + (n.sessionDate || n.id));
      ui.set(line, prefix + when + ' – downloaded ✔' + (dup ? '  ⚠ same file as ' + dup + ', check it' : ''), dup ? 'warn' : 'ok');
    }

    async function getPdf(p, n) {
      const when = usDate(n.sessionDate);
      const s = stOf(n);
      if (!s.line) s.line = p.g.log(when + ' – getting note from InSync…');
      else ui.set(s.line, when + ' – trying again…');
      const res = await fetchInSync(n);
      if (!res.buf) return fail(p, n, res.msg, !res.final);
      p.got++;
      p.fromInSync++;
      await saveInSync(p, n, res.buf, s.line, '');
    }
    function fail(p, n, msg, mayRetry) {
      const s = stOf(n);
      if (mayRetry && !s.retried) {
        s.retried = true;
        p.retry.push(n);
        ui.set(s.line, usDate(n.sessionDate) + ' – will try again (' + msg + ')', 'dim');
        return 'retry';
      }
      return buildLocal(p, n, false, 'InSync PDF unavailable: ' + msg);
    }

    // A PDF of the note as it stands in the portal, for notes InSync has no PDF of.
    function buildLocal(p, n, notInSync, why) {
      const s = stOf(n), when = usDate(n.sessionDate);
      if (!s.line) s.line = p.g.log(when + ' – building PDF from the portal…');
      try {
        const status = shownStatus.get(n.id) || prettyStatus(n);
        const banner = notInSync
          ? 'NOT YET IN INSYNC (InSync status: ' + status + '). Built from the note as submitted in the Serenity Ops Portal; this is not the signed InSync note.'
          : 'PORTAL COPY (' + why + '). Built from the note as submitted in the Serenity Ops Portal; this is not the signed InSync note.';
        const bytes = notePdf(n, p.c.name, banner);
        p.got++;
        p.built++;
        saveBlob(new Blob([bytes], { type: 'application/pdf' }),
          p.c.name + ' - ' + VISIT_TYPE + ' - ' + (n.sessionDate || n.id) + (notInSync ? ' (not in InSync yet)' : ' (portal copy)'));
        ui.set(s.line, when + ' – built from the portal ✔ (' + (notInSync ? 'not in InSync yet: ' + status : why) + ')', 'ok');
      } catch (e) {
        console.error(e);
        ui.set(s.line, when + ' – could not build the PDF (' + e.message + ')', 'bad');
      }
      return 'built';
    }

    // Rounds: everything that's needed goes out at once; after a temporary
    // failure, the next round goes one at a time in case InSync was overloaded.
    let oneAtATime = false;
    for (let round = 0; round < 20; round++) {
      const jobs = [];
      plans.forEach(p => {
        let need = HOW_MANY - p.got;
        while (need > 0) {
          const n = p.retry.shift() || nextNote(p);
          if (!n) break;
          jobs.push({ p: p, n: n });
          need--;
        }
      });
      if (!jobs.length) break;
      let retries = 0;
      await pool(jobs, oneAtATime ? 1 : PORTAL_AT_ONCE, async j => {
        if (j.n.canViewInSyncPdf === false) return buildLocal(j.p, j.n, true);
        if (await getPdf(j.p, j.n) === 'retry') retries++;
      });
      oneAtATime = retries > 0;
    }

    // 4. A client with no signed InSync note among those: also their last signed
    //    one, for the treatment plan's goals (only InSync's PDF has them). Looked
    //    for in the notes on the page first, then further back, a page at a time.
    const needGoals = plans.filter(p => p.fromInSync === 0 && p.got > 0);
    if (needGoals.length) {
      const known = new Map(notes.map(n => [n.id, n]));
      const signedOf = p => [...known.values()]
        .filter(n => isClients(p.c, n) && n.canViewInSyncPdf !== false && !st.has(n.id))
        .sort((a, b) => (b.sessionDate || '').localeCompare(a.sessionDate || '') || (b.sessionStartMinutes || 0) - (a.sessionStartMinutes || 0));
      const viewParams = new URLSearchParams();
      ['viewAsPeerId', 'asRole', 'viewAsRoleKey', 'company', 'trainualOverrideEmail'].forEach(k => { if (cur.get(k)) viewParams.set(k, cur.get(k)); });
      let searching = null;
      for (let page = 1; page <= 100 && needGoals.some(p => !signedOf(p).length); page++) {
        if (!searching) searching = ui.log('Looking further back for a signed note…', 'dim');
        const q = new URLSearchParams(viewParams);
        q.set('sessionNotesPage', String(page));
        q.set('sessionNotesPageSize', '100');
        let d = null;
        try {
          const r = await fetch('/api/peer-services/page?' + q, { cache: 'no-store', credentials: 'same-origin' });
          d = await r.json();
          if (!r.ok || !d || d.ok === false) d = null;
        } catch (e) { d = null; }
        if (!d) { ui.set(searching, 'Could not load older session notes from the portal.', 'bad'); break; }
        const batch = d.recentSessionNotes || [];
        batch.forEach(n => { if (n && n.id && !known.has(n.id)) known.set(n.id, n); });
        const pg = d.sessionNotePagination || {};
        ui.set(searching, 'Looking further back for a signed note… ' + known.size + (pg.total ? ' of ' + pg.total : '') + ' notes checked', 'dim');
        if (!batch.length || !pg.hasMore || page >= (pg.pageCount || 1)) break;
      }
      if (searching) ui.set(searching, 'Checked ' + known.size + ' notes for signed ones.', 'dim');

      await pool(needGoals, PORTAL_AT_ONCE, async p => {
        const tryList = signedOf(p).slice(0, 3);
        const lineEl = p.g.log('Last signed note (for the goals): ' + (tryList.length ? 'getting it from InSync…' : 'none found'),
          tryList.length ? '' : 'bad');
        for (const n of tryList) {
          stOf(n);
          ui.set(lineEl, 'Last signed note (for the goals): ' + usDate(n.sessionDate) + ' – getting it from InSync…');
          let res = await fetchInSync(n);
          if (!res.buf && !res.final) res = await fetchInSync(n);
          if (res.buf) {
            p.goals = n;
            await saveInSync(p, n, res.buf, lineEl, 'Last signed note (for the goals): ');
            return;
          }
          ui.set(lineEl, 'Last signed note (for the goals): ' + usDate(n.sessionDate) + ' – ' + res.msg, 'dim');
        }
        if (tryList.length) p.g.log('No signed note with goals could be downloaded.', 'bad');
      });
    }
    await saveChain;

    let total = 0, short = 0, built = 0, goals = 0;
    plans.forEach(p => {
      total += p.got;
      built += p.built;
      if (p.goals) { total++; goals++; }
      if (p.got < HOW_MANY) { short++; p.g.log('Only ' + p.got + ' of ' + HOW_MANY + ' in the notes loaded on the page.', 'bad'); }
    });
    const secs = Math.round((Date.now() - t0) / 1000);
    const extra = [
      built ? built + ' built from the portal because InSync has no PDF of them yet' : '',
      goals ? goals + ' last signed note' + (goals === 1 ? '' : 's') + ' added for the goals' : ''].filter(Boolean).join('; ');
    ui.log(short
      ? 'Finished in ' + secs + ' s – ' + total + ' PDFs. To reach older notes, choose a bigger "Per page" under Session Notes and run it again.'
      : 'Done in ' + secs + ' s – ' + total + ' PDFs downloaded' + (extra ? ' (' + extra + ')' : '') + '.',
      short ? 'bad' : 'ok');
  }

  function usDate(iso) {
    const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso || '');
    return m ? +m[2] + '/' + +m[3] + '/' + m[1] : (iso || '');
  }

  function prettyStatus(n) {
    const raw = n.insyncDeliveryState || n.insyncRemoteStatus || n.status || '';
    const t = String(raw).replace(/^IN_SYNC_/, '').replace(/_/g, ' ').toLowerCase().replace(/\b\w/g, c => c.toUpperCase());
    return t || 'Not in InSync';
  }

  /* ===== Note -> PDF, laid out like the InSync encounter printout =====
   * pss-crm's import (src/utils/portalPrints/blocEncounter.ts) reads it the same
   * way as a printout from InSync: the Patient / Visit / Encounter columns and the
   * Start / End Time line before "Note of Session"; each section's label on a line
   * of its own, in InSync's order; the interventions' names beside their label and
   * a "Name: ..." line for each; "Diagnosis" after the Plan, where the note ends;
   * "Patient: ... Visit: ..." at the top of every later page and "Page N / M" at
   * the bottom of every page (both left out of the note when it's read). There is
   * no treatment plan in it (the portal has none): the goals come from a signed note. */
  function notePdf(n, clientName, banner) {
    const pad = x => String(x).padStart(2, '0');
    const d = /^(\d{4})-(\d{2})-(\d{2})/.exec(n.sessionDate || '');
    const at = mins => {
      if (!d || mins == null) return '';
      const t = new Date(+d[1], +d[2] - 1, +d[3], 0, mins);
      const h = t.getHours();
      return pad(t.getMonth() + 1) + '/' + pad(t.getDate()) + '/' + t.getFullYear() + ' ' + pad(h % 12 || 12) + ':' + pad(t.getMinutes()) + ' ' + (h < 12 ? 'AM' : 'PM');
    };
    const visit = d ? d[2] + '/' + d[3] + '/' + d[1] : (n.sessionDate || '');
    const b = /^(\d{4})-(\d{2})-(\d{2})/.exec(n.clientDateOfBirth || '');
    const dob = b ? b[2] + '/' + b[3] + '/' + b[1] : '';
    const dur = n.durationMinutes;
    const type = n.derivedEncounterTypeLabel || VISIT_TYPE;
    const NAMES = { NON_ENGLISH: 'Other than English', IN_PERSON: 'In Person', CLIENT_HOME: 'Client Home' };
    const words = v => NAMES[v] || String(v || '').replace(/_/g, ' ').toLowerCase().replace(/\b\w/g, c => c.toUpperCase());
    const place = [n.locationStreetAddress, n.locationCity, [n.locationState, n.locationPostalCode].filter(Boolean).join(' ')]
      .filter(Boolean).join(', ') || n.locationText || words(n.locationCategory);
    const paras = text => String(text || '').split(/\n+/).map(t => t.trim()).filter(Boolean);

    const L = 50, C2 = 232, C3 = 392, R = 545;
    const B = [];     // blocks: { cells: [{ x, w, paras: [runs] }], size, gap, color }; runs: [[text, bold]]
    const line = (runs, size, gap, color, x) => B.push({ cells: [{ x: x || L, w: R - (x || L), paras: [runs] }], size: size, gap: gap, color: color });
    const label = (text, gap) => line([[text, 1]], 10, gap == null ? 10 : gap);
    const text = (t, gap) => paras(t).forEach((para, i) => line([[para, 0]], 10, i ? 4 : 3));
    const section = (name, t) => { if (paras(t).length) { label(name); text(t); } };

    if (n.companyName) line([[n.companyName, 1]], 12, 0);
    line([[banner, 1]], 9, n.companyName ? 6 : 0, '0.62 0.1 0.1');
    B.push({ size: 10, gap: 14, cells: [
      { x: L, w: C2 - L - 18, paras: [[['Patient Details', 1]]] },
      { x: C2, w: C3 - C2 - 18, paras: [[['Visit Details', 1]]] },
      { x: C3, w: R - C3, paras: [[['Encounter Details', 1]]] }] });
    B.push({ size: 9, gap: 4, cells: [
      { x: L, w: C2 - L - 18, paras: [[['Name: ', 1], [clientName, 0]]].concat(dob ? [[['DOB: ', 1], [dob, 0]]] : []) },
      { x: C2, w: C3 - C2 - 18, paras: [[['Visit Date: ', 1], [visit, 0]]] },
      { x: C3, w: R - C3, paras: [[['Encounter Type: ', 1], [type, 0]]] }] });
    B.push({ size: 9, gap: 8, cells: [
      { x: L, w: C2 - L - 18, paras: [[['Start Time: ', 1], [at(n.sessionStartMinutes), 0]]] },
      { x: C2, w: C3 - C2 - 18, paras: [[['End Time: ', 1], [dur != null ? at((n.sessionStartMinutes || 0) + dur) : '', 0]]] },
      { x: C3, w: R - C3, paras: [[['Total Time: ', 1], [dur != null ? Math.floor(dur / 60) + ' hr ' + (dur % 60) + ' min' : '', 0]]] }] });
    line([['Note of Session', 1]], 13, 14);
    line([[type, 0]], 9, 2, '0.35 0.35 0.35');
    line([[[words(n.sessionLanguageCategory), words(n.sessionMode), words(n.locationCategory)].filter(Boolean).join(' / ') +
      (n.isOffsite ? ' / Off-site' : '') + (n.peerName ? ' – Peer: ' + n.peerName : ''), 0]], 9, 1, '0.35 0.35 0.35');
    if (n.personsPresent) B.push({ size: 10, gap: 10, cells: [
      { x: L, w: C2 - L - 18, paras: [[['Persons Present:', 1]]] },
      { x: C2, w: R - C2, paras: [[[n.personsPresent, 0]]] }] });
    section('Location of Meeting:', place);
    section('Justification for Offsite Delivery:', n.offsiteJustification);
    section('Focus of the meeting:', n.focusOfMeeting);
    section('What activities took place, and for how long?', n.activitiesSummary);
    const iv = Array.isArray(n.interventions) ? n.interventions.filter(x => x && (x.label || x.details)) : [];
    if (iv.length) {
      B.push({ size: 10, gap: 10, cells: [
        { x: L, w: C2 - L - 18, paras: [[['Peer Support Interventions:', 1]]] },
        { x: C2, w: R - C2, paras: [[[iv.map(x => x.label).filter(Boolean).join(', '), 0]]] }] });
      iv.forEach((x, i) => { if (x.details) line([[(x.label || 'Intervention') + ': ', 1], [x.details, 0]], 10, i ? 5 : 3); });
    } else if (n.interventionDetails) {
      section('Peer Support Interventions:', n.interventionDetails);
    }
    section("Patient's Response/Content:", n.patientResponse);
    section('Plan:', n.nextPlan);
    // Where the note ends, as on the InSync printout.
    label('Diagnosis', 16);
    line([['Not in this copy: it was built from the Serenity Ops Portal, which has no diagnosis or treatment plan. ' +
      'The treatment plan and its goals are on the signed InSync notes.', 0]], 9, 3, '0.35 0.35 0.35');
    if (n.submittedAt) {
      const t = new Date(n.submittedAt);
      line([['Submitted in the Serenity Ops Portal' + (n.peerName ? ' by ' + n.peerName : '') + ' on ' +
        (isNaN(t) ? n.submittedAt : t.toLocaleString('en-US')) + '.', 0]], 9, 6, '0.35 0.35 0.35');
    }

    const header = [
      { x: L, w: 260, text: 'Patient: ' + clientName + (dob ? ' - ' + dob : '') },
      { x: 330, w: R - 330, text: 'Visit: ' + visit + ' (' + VISIT_TYPE + ')' }];
    return makePdf(clientName + ' ' + visit, B, header, 'Serenity Ops Portal copy - not the signed InSync note');
  }

  /* ===== Minimal PDF writer: A4, Helvetica, wrapped text in columns, page numbers ===== */
  function makePdf(title, blocks, header, footer) {
    const HELV = [278,278,355,556,556,889,667,191,333,333,389,584,278,333,278,278,556,556,556,556,556,556,556,556,556,556,278,278,584,584,584,556,1015,667,667,722,722,667,611,778,722,278,500,667,556,833,722,778,667,778,722,667,611,722,667,944,667,667,611,278,278,278,469,556,333,556,556,500,556,556,278,556,556,222,222,500,222,833,556,556,556,556,333,500,278,556,500,722,500,500,500,334,260,334,584];
    const HELV_B = [278,333,474,556,556,889,722,238,333,333,389,584,278,333,278,278,556,556,556,556,556,556,556,556,556,556,333,333,584,584,584,611,975,722,722,722,722,667,611,778,722,278,556,722,611,833,722,778,667,778,722,667,611,722,667,944,667,667,611,333,278,333,584,556,333,556,611,556,611,556,333,611,611,278,278,556,278,889,611,611,611,611,389,556,333,611,556,778,556,556,500,389,280,389,584];
    const EXTRA = { '‘': [0x91, 222, 278], '’': [0x92, 222, 278], '“': [0x93, 333, 500], '”': [0x94, 333, 500],
      '•': [0x95, 350, 350], '–': [0x96, 556, 556], '—': [0x97, 1000, 1000], '…': [0x85, 1000, 1000] };
    const width = [new Array(256).fill(556), new Array(256).fill(556)];
    for (let c = 32; c < 127; c++) { width[0][c] = HELV[c - 32]; width[1][c] = HELV_B[c - 32]; }
    Object.keys(EXTRA).forEach(k => { const e = EXTRA[k]; width[0][e[0]] = e[1]; width[1][e[0]] = e[2]; });
    const enc = str => {   // text -> WinAnsi byte codes
      const out = [];
      for (const ch of String(str).normalize('NFC')) {
        const c = ch.codePointAt(0);
        if (c >= 32 && c < 127) out.push(c);
        else if (EXTRA[ch]) out.push(EXTRA[ch][0]);
        else if (c === 9 || c === 0xA0) out.push(32);
        else if (c === 0xAD) out.push(45);
        else if (c > 0xA0 && c < 0x100) out.push(c);
        else if (c >= 32) out.push(63);
      }
      return out;
    };
    const hex = bytes => '<' + bytes.map(x => (x < 16 ? '0' : '') + x.toString(16)).join('') + '>';
    const measure = (bytes, bold, size) => bytes.reduce((w, x) => w + width[bold ? 1 : 0][x], 0) * size / 1000;

    // A paragraph's runs -> lines that fit `maxW`, each a list of { b: bytes, bold, sp } words.
    const wrap = (runs, size, maxW) => {
      const toks = [];
      runs.forEach(([t, bold]) => {
        const all = String(t).split(/ +/).filter(Boolean), trailing = / $/.test(t);
        all.forEach((w, i) => {
          let bytes = enc(w);
          while (measure(bytes, bold, size) > maxW && bytes.length > 1) {
            let k = bytes.length - 1;
            while (k > 1 && measure(bytes.slice(0, k), bold, size) > maxW) k--;
            toks.push({ b: bytes.slice(0, k), bold: bold, sp: false });
            bytes = bytes.slice(k);
          }
          toks.push({ b: bytes, bold: bold, sp: i < all.length - 1 || trailing });
        });
      });
      const lines = [];
      let cur = [], lw = 0;
      toks.forEach(tk => {
        const w = measure(tk.b, tk.bold, size);
        const prev = cur[cur.length - 1];
        const spW = prev && prev.sp ? measure([32], prev.bold, size) : 0;
        if (cur.length && lw + spW + w > maxW) { lines.push(cur); cur = []; lw = 0; }
        lw += (cur.length ? spW : 0) + w;
        cur.push(tk);
      });
      if (cur.length) lines.push(cur);
      return lines;
    };

    const PW = 595, PH = 842, TOP = 792, BOTTOM = 64;
    const pages = [];
    let ops, y;
    const newPage = () => { ops = []; pages.push(ops); y = TOP; };
    newPage();
    const draw = (x, yy, size, bold, bytes, color) => {
      if (!bytes.length) return;
      ops.push((color || '0 0 0') + ' rg BT /' + (bold ? 'F2' : 'F1') + ' ' + size + ' Tf 1 0 0 1 ' +
        x.toFixed(2) + ' ' + yy.toFixed(2) + ' Tm ' + hex(bytes) + ' Tj ET');
    };
    const drawLine = (x, ln, size, color) => {
      let run = [], runBold = null;
      const flush = () => { if (run.length) { draw(x, y, size, runBold, run, color); x += measure(run, runBold, size); } run = []; };
      ln.forEach((tk, i) => {
        if (runBold !== null && tk.bold !== runBold) flush();
        runBold = tk.bold;
        run = run.concat(tk.b);
        if (tk.sp && i < ln.length - 1) run.push(32);
      });
      flush();
    };

    blocks.forEach(blk => {
      const size = blk.size, lh = size * 1.32;
      const cols = blk.cells.map(c => ({ x: c.x, lines: [].concat(...c.paras.map(r => wrap(r, size, c.w))) }));
      const rows = Math.max(1, ...cols.map(c => c.lines.length));
      y -= blk.gap || 0;
      for (let i = 0; i < rows; i++) {
        if (y - lh < BOTTOM) newPage();
        y -= lh;
        cols.forEach(c => { if (c.lines[i]) drawLine(c.x, c.lines[i], size, blk.color); });
      }
    });

    // "Patient: ... Visit: ..." from page 2 on, and "... Page N / M" on every page
    const N = pages.length;
    pages.forEach((pg, i) => {
      ops = pg;
      if (i > 0) header.forEach(h => {
        let hb = enc(h.text);
        while (hb.length > 4 && measure(hb, false, 8) > h.w) hb = hb.slice(0, -1);
        draw(h.x, 815, 8, false, hb, '0.4 0.4 0.4');
      });
      draw(50, 34, 8, false, enc(footer), '0.4 0.4 0.4');
      const pn = enc('Page ' + (i + 1) + ' / ' + N);
      draw(545 - measure(pn, false, 8), 34, 8, false, pn, '0.4 0.4 0.4');
    });

    // assemble the file
    const objs = [];
    const add = body => { objs.push(body); return objs.length; };
    const catalog = add(null), pagesObj = add(null);
    const f1 = add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
    const f2 = add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>');
    const info = add('<< /Title ' + hex(enc(title)) + ' /Producer (InSync Peer Support PDFs bookmarklet) >>');
    const kids = pages.map(pg => {
      const content = pg.join('\n');
      const c = add('<< /Length ' + content.length + ' >>\nstream\n' + content + '\nendstream');
      return add('<< /Type /Page /Parent ' + pagesObj + ' 0 R /MediaBox [0 0 ' + PW + ' ' + PH + '] /Contents ' + c +
        ' 0 R /Resources << /Font << /F1 ' + f1 + ' 0 R /F2 ' + f2 + ' 0 R >> >> >>');
    });
    objs[catalog - 1] = '<< /Type /Catalog /Pages ' + pagesObj + ' 0 R >>';
    objs[pagesObj - 1] = '<< /Type /Pages /Kids [' + kids.map(k => k + ' 0 R').join(' ') + '] /Count ' + kids.length + ' >>';
    let out = '%PDF-1.4\n';
    const offsets = objs.map((body, i) => { const o = out.length; out += (i + 1) + ' 0 obj\n' + body + '\nendobj\n'; return o; });
    const xref = out.length;
    out += 'xref\n0 ' + (objs.length + 1) + '\n0000000000 65535 f \n' +
      offsets.map(o => String(o).padStart(10, '0') + ' 00000 n \n').join('') +
      'trailer\n<< /Size ' + (objs.length + 1) + ' /Root ' + catalog + ' 0 R /Info ' + info + ' 0 R >>\nstartxref\n' + xref + '\n%%EOF\n';
    return new TextEncoder().encode(out);
  }

  function portalPdfError(status, code) {
    if (status === 401) return 'portal session ended, sign in again';
    if (status === 403) return 'not available to your account';
    if (status === 404) return 'note no longer available';
    if (code === 'insync_note_unavailable') return 'no signed InSync PDF';
    if (code === 'insync_note_context_changed') return 'note changed, reload the page';
    return 'InSync error' + (status ? ' ' + status : '');
  }

  /* =====================================================================
   * InSync (Facesheet)
   * ===================================================================== */
  async function runInSync() {
    const $ = window.jQuery;
    // What to download. Park Slope's own InSync (pscmh) has three: its peer notes, its
    // therapists' progress notes, and the newest Treatment Plan visit (the client's whole plan).
    const parkSlope = /^pscmh\./i.test(location.hostname);
    const wanted = VISIT_TYPE.toLowerCase();
    const wants = parkSlope ? [
      { label: 'Peer Support', count: HOW_MANY, match: t => /peer support/i.test(t) },
      // "TH - Individual 45 minutes" and the like; not an assessment ("TH - PA1") or an intake.
      { label: 'Therapy', count: HOW_MANY, match: t => /^TH\b/i.test(t) && !/\bPA\d*\b|assess|intake|evaluat/i.test(t) },
      { label: 'Treatment Plan', count: 1, match: t => /treatment plan/i.test(t) },
      // "Intake Non-Billable": the newest one.
      { label: 'Intake', count: 1, match: t => /^intake\b/i.test(t) }
    ] : [{ label: VISIT_TYPE, count: HOW_MANY, match: t => t.toLowerCase().includes(wanted) }];
    ui.panel(parkSlope ? 'Park Slope notes' : VISIT_TYPE + ' notes');
    const t0 = Date.now();

    const base = (window.BaseURL || (location.origin + '/')).replace(/\/?$/, '/');
    const post = (path, data, opts) => new Promise((resolve, reject) => {
      $.ajax(Object.assign({ type: 'POST', url: base + path, data: data }, opts || {}))
        .done(resolve)
        .fail((xhr, status) => reject(new Error(path.split('?')[0] + ' failed (' + (xhr.status || status) + ')')));
    });
    const postJSON = (path, obj) => post(path, JSON.stringify(obj),
      { contentType: 'application/json; charset=utf-8', dataType: 'json' });
    const hidden = (html, id, dflt) => {
      const m = html.match(new RegExp('id="' + id + '"[^>]*?value="([^"]*)"'));
      return m ? m[1] : dflt;
    };

    const ribbon = document.querySelector('#divPatientRibbonPatientInfo span');
    const patient = clean(ribbon ? ribbon.textContent : '') || 'Patient';

    // 1. encounter list
    async function getEncounters(pageSize) {
      const html = await post('Facesheet/FSEncounterReload',
        { PageSize: pageSize, SortBy: 'VisitDateNTime DESC' }, { dataType: 'html' });
      const doc = new DOMParser().parseFromString(html, 'text/html');
      const table = doc.querySelector('table.fsencounterdataclass') || doc.querySelector('table');
      const total = parseInt(table && table.getAttribute('fscount'), 10) || 0;
      let typeCol = 2;
      doc.querySelectorAll('thead th').forEach((th, i) => {
        if (th.textContent.trim().toLowerCase() === 'type') typeCol = i;
      });
      const rows = [];
      doc.querySelectorAll('tr.trfslist').forEach(tr => {
        const tds = tr.querySelectorAll('td');
        const typeTd = tds[typeCol];
        const type = typeTd ? (typeTd.getAttribute('title') || typeTd.textContent).trim() : '';
        const noteImg = tr.querySelector('[id^="EditEncNotePop_"]');
        const m = ((noteImg && noteImg.getAttribute('onclick')) || '').match(
          /OpenFSEncounterNote\(\s*this\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*'([^']*)'\s*,\s*(\d+)\s*,\s*(\d+)/);
        // Without the click handler, the row's own attributes say the same.
        const attr = (sel, name) => { const el = tr.querySelector(sel); return el ? el.getAttribute(name) : null; };
        const eid = m ? m[1] : ((noteImg && /^EditEncNotePop_(\d+)$/.exec(noteImg.id)) || [])[1] || null;
        const status = m ? +m[6] : +(attr('[encounterstaus]', 'encounterstaus') || NaN);
        const dm = (tds[0] ? tds[0].textContent : '').match(/(\d{1,2})\/(\d{1,2})\/(\d{4})/);
        rows.push({
          type: type,
          eid: eid,
          pid: m ? m[2] : (attr('[data-patientid]', 'data-patientid') || attr('[patientid]', 'patientid')),
          providerId: m ? m[5] : (attr('[data-encounterproviderid]', 'data-encounterproviderid') || attr('[providerid]', 'providerid')),
          status: Number.isFinite(status) ? status : null,
          // In progress (status 2) means not signed yet: no PDF. Status 3 and up are signed.
          inProgress: !!tr.querySelector('img[src*="encInprogress"]') || status === 2,
          dateText: dm ? dm[0] : '',
          dateIso: dm ? dm[3] + '-' + ('0' + dm[1]).slice(-2) + '-' + ('0' + dm[2]).slice(-2) : ''
        });
      });
      return { rows: rows, total: total };
    }

    // 2-5. one encounter -> temp PDF link (these steps run one note at a time)
    async function getNotePdfUrl(enc) {
      const ra = await postJSON('CommonFunctions/SetChartRestrictionSession',
        { ProviderId: +enc.providerId, EncounterId: +enc.eid });
      if (ra && !ra.NoRestriction && ra.ViewAccess > 0) throw new Error('restricted encounter');

      const page = await post('EncounterNote/EncounterNote?isScritAdd=0&pid=' + enc.pid + '&eid=' + enc.eid,
        {}, { dataType: 'html' });

      const res = await post('EncounterNote/GetDefaultNote', {
        EncounterNoteBaseData: {
          IsNeedToGeneretePDF: true,
          EncounterID: enc.eid,
          PatientID: enc.pid,
          IsSignatureControlDisplay: hidden(page, 'hdnIsSignatureControlDisplay', 'true'),
          PracticeId: hidden(page, 'hdnPracticeId', ''),
          ConfigType: hidden(page, 'hdnConfigType', '0'),
          TPChartingElementName: '',
          isFromCarePlan: hidden(page, 'hdnIsFromCarePlan', '0') === '1'
        }
      }, { dataType: 'json' });
      const style = res && res.EncounterNoteStyle;
      if (!style) throw new Error('no note found');
      if (style.IsEncounterClose === false) throw new Error('note not signed yet');
      style.CallFrom = hidden(page, 'hdnCallFrom', '0');

      const noteHtml = await post('EncounterNote/LoadDefaultNote', { EncounterNoteStyle: style }, { dataType: 'html' });
      const doc = new DOMParser().parseFromString(noteHtml, 'text/html');
      const frame = doc.querySelector('iframe[src*="viewer.html"]');
      let pdfUrl = null;
      if (frame) {
        const v = new URL(frame.getAttribute('src'), location.href).searchParams;
        pdfUrl = v.get('tpathURL') || v.get('file');
      }
      if (!pdfUrl) {
        const m = noteHtml.match(/https?:\/\/[^"'&\s]+\/temp\/[^"'&\s]+?\.pdf/i);
        pdfUrl = m && m[0];
      }
      if (!pdfUrl) throw new Error('no PDF, note may not be closed');
      const u = new URL(pdfUrl, location.href);
      return location.origin + u.pathname + u.search;
    }

    // 6. temp PDF -> file (runs in the background while the next note is prepared)
    async function downloadPdf(enc, url, line, label) {
      try {
        const r = await fetch(url, { credentials: 'same-origin' });
        if (!r.ok) throw new Error('PDF download failed (' + r.status + ')');
        const buf = await r.arrayBuffer();
        if (!isPdf(buf)) throw new Error('response was not a PDF');
        const dup = await sameAs(buf, label + ' ' + enc.dateText);
        saveBlob(new Blob([buf], { type: 'application/pdf' }), patient + ' - ' + label + ' - ' + (enc.dateIso || enc.eid));
        ui.set(line, enc.dateText + ' – downloaded ✔' + (dup ? '  ⚠ same file as ' + dup + ', check it' : ''), dup ? 'warn' : 'ok');
        return true;
      } catch (e) {
        ui.set(line, enc.dateText + ' – skipped (' + e.message + ')', 'dim');
        return false;
      }
    }

    const listLine = ui.log('Reading encounter list\u2026');
    let size = 20, list;
    for (;;) {
      list = await getEncounters(size);
      if (list.rows.length >= list.total || list.rows.length < size) break;
      // Enough of every group (with room for a few unsigned ones)? Park Slope's treatment plan
      // can be far back, so there the whole list is read.
      const enough = !parkSlope && wants.every(w => list.rows.filter(r => r.eid && w.match(r.type) && !r.inProgress).length >= w.count + 2);
      if (enough) break;
      size = Math.min(list.total || size * 4, parkSlope ? 2000 : size * 4);
    }
    ui.set(listLine, 'Read ' + list.rows.length + ' visit' + (list.rows.length === 1 ? '' : 's') + '.', 'dim');

    let got = 0, asked = 0;
    const short = [];
    for (const w of wants) {
      const out = wants.length > 1 ? ui.group(w.label) : { log: ui.log };
      asked += w.count;
      const candidates = list.rows.filter(r => r.eid && w.match(r.type));
      if (!candidates.length) {
        out.log('No "' + w.label + '" visits found for this patient.', 'bad');
        short.push(w.label + ': none');
        continue;
      }
      let done = 0, idx = 0;
      while (done < w.count && idx < candidates.length) {
        const downloads = [];
        while (done + downloads.length < w.count && idx < candidates.length) {
          const enc = candidates[idx++];
          if (enc.inProgress) { out.log(enc.dateText + ' \u2013 skipped (in progress, not signed)', 'dim'); continue; }
          const line = out.log(enc.dateText + ' \u2013 getting note\u2026');
          try {
            const url = await getNotePdfUrl(enc);
            ui.set(line, enc.dateText + ' \u2013 downloading\u2026');
            downloads.push(downloadPdf(enc, url, line, w.label));
          } catch (e) {
            ui.set(line, enc.dateText + ' \u2013 skipped (' + e.message + ')', 'dim');
          }
        }
        done += (await Promise.all(downloads)).filter(Boolean).length;
        if (!downloads.length) break;
      }
      got += done;
      if (done < w.count) short.push(w.label + ': ' + done + ' of ' + w.count);
    }
    await saveChain;
    const secs = Math.round((Date.now() - t0) / 1000);
    if (wants.length === 1) {
      ui.log(got === asked
        ? 'Done in ' + secs + ' s \u2013 ' + got + ' PDFs downloaded.'
        : 'Finished \u2013 only ' + got + ' of ' + asked + ' PDFs could be downloaded.',
        got === asked ? 'ok' : 'bad');
    } else {
      ui.log(short.length
        ? 'Finished in ' + secs + ' s \u2013 ' + got + ' PDF' + (got === 1 ? '' : 's') + ' downloaded. Fewer than asked: ' + short.join('; ') + '.'
        : 'Done in ' + secs + ' s \u2013 ' + got + ' PDFs downloaded.',
        short.length ? 'bad' : 'ok');
    }
  }
})();
