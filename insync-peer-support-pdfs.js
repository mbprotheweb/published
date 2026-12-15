/*
 * Download the last N "Peer Support" InSync notes as PDFs.
 * Works on two sites:
 *
 *   InSync (*.insynchcs.com) - open a patient's Facesheet, click the bookmark.
 *     Downloads that patient's last HOW_MANY notes of VISIT_TYPE.
 *
 *   Serenity Ops Portal (portal.linksnetwork.com) - click the bookmark on any
 *     portal page. A box asks which client, how many notes and which visit type.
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
 *   In-progress (unsigned) encounters have no PDF yet, so they are skipped.
 *
 * Portal steps (the same calls the Peer Services page makes):
 *   1. GET  /api/peer-services/page        -> all session notes (100 per page)
 *   2. ask: client, how many, visit type
 *   3. POST /api/peer-services/insync-note-pdf {sessionNoteId} for each note
 *   Notes without a signed InSync PDF yet are skipped.
 */
(async () => {
  /* ===== Settings ===== */
  const VISIT_TYPE = 'Peer Support'; // InSync: visit types containing this text (portal: default in the box)
  const HOW_MANY = 3;                // InSync: how many notes (portal: default in the box)

  if (window.__psNotesBusy) { alert('Already downloading, please wait.'); return; }

  const onPortal = /(^|\.)linksnetwork\.com$/i.test(location.hostname) || /^\/app\/peer-services/i.test(location.pathname);
  const onInSync = !onPortal && !!window.jQuery && /facesheet/i.test(location.pathname);
  if (!onPortal && !onInSync) {
    alert('Open a patient\'s Facesheet in InSync, or the Serenity Ops Portal, then click this bookmark again.');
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
  const usedNames = {};
  function saveBlob(blob, baseName) {
    let name = clean(baseName);
    usedNames[name] = (usedNames[name] || 0) + 1;
    if (usedNames[name] > 1) name += ' (' + usedNames[name] + ')';
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = name + '.pdf';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }
  const prefs = {
    get() { try { return JSON.parse(localStorage.getItem('psNotesPrefs') || '{}') || {}; } catch (e) { return {}; } },
    set(v) { try { localStorage.setItem('psNotesPrefs', JSON.stringify(v)); } catch (e) { /* ignore */ } }
  };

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
      'padding:10px 14px;font-size:13px;color:#222;box-shadow:0 4px 14px rgba(0,0,0,.25);max-width:400px;line-height:1.45}' +
      '.hd{font-weight:bold;margin-bottom:4px;display:flex;justify-content:space-between;gap:14px}.x{cursor:pointer;color:#666}' +
      '.ok{color:#1a7f37}.bad{color:#b00}.dim{color:#888}' +
      '.ov{position:fixed;inset:0;z-index:2147483647;background:rgba(0,0,0,.35);display:flex;align-items:center;justify-content:center}' +
      '.card{background:#fff;color:#222;border-radius:10px;padding:18px 20px;width:400px;max-width:92vw;box-shadow:0 10px 30px rgba(0,0,0,.3);font-size:14px}' +
      '.card h2{margin:0 0 6px;font-size:17px}.sub{color:#666;font-size:12px;margin-bottom:6px}' +
      'label{display:block;margin:12px 0 4px;font-weight:bold;font-size:13px}' +
      'select,input{width:100%;padding:7px 8px;border:1px solid #bbb;border-radius:6px;font-size:14px;background:#fff;color:#222}' +
      '.two{display:flex;gap:12px}.two>div{flex:1}' +
      '.btns{display:flex;justify-content:flex-end;gap:8px;margin-top:18px}' +
      'button{padding:8px 16px;border-radius:6px;border:1px solid #2a6ebb;font-size:14px;cursor:pointer;background:#fff;color:#2a6ebb}' +
      'button.go{background:#2a6ebb;color:#fff}button:disabled{opacity:.5;cursor:default}' +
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
    const log = (msg, cls) => {
      const d = document.createElement('div');
      d.textContent = msg;
      if (cls) d.className = cls;
      logEl.appendChild(d);
    };
    const update = (msg, cls) => {
      if (!logEl.lastChild) return log(msg, cls);
      logEl.lastChild.textContent = msg;
      logEl.lastChild.className = cls || '';
    };
    const remove = () => host.remove();
    return { root, panel, log, update, remove };
  })();

  try {
    if (onPortal) await runPortal();
    else await runInSync();
  } catch (e) {
    ui.panel(VISIT_TYPE + ' notes');
    ui.log('Error: ' + e.message, 'bad');
    console.error(e);
  } finally {
    window.__psNotesBusy = false;
  }

  /* =====================================================================
   * Serenity Ops Portal
   * ===================================================================== */
  async function runPortal() {
    ui.panel('InSync notes');
    ui.log('Loading your session notes…');

    // Keep the view the page is showing (e.g. a supervisor viewing a peer).
    const cur = new URLSearchParams(location.search);
    const viewParams = new URLSearchParams();
    ['viewAsPeerId', 'asRole', 'viewAsRoleKey', 'company', 'trainualOverrideEmail'].forEach(k => {
      if (cur.get(k)) viewParams.set(k, cur.get(k));
    });
    const pdfParams = new URLSearchParams();
    ['viewAsPeerId', 'asRole'].forEach(k => { if (cur.get(k)) pdfParams.set(k, cur.get(k)); });

    // 1. all session notes
    const notes = [], seen = {};
    let assignments = [];
    for (let page = 1; page <= 200; page++) {
      const q = new URLSearchParams(viewParams);
      q.set('sessionNotesPage', String(page));
      q.set('sessionNotesPageSize', '100');
      const r = await fetch('/api/peer-services/page?' + q, { cache: 'no-store', credentials: 'same-origin' });
      if (r.status === 401) throw new Error('your portal session has ended. Sign in again.');
      let d = null;
      try { d = await r.json(); } catch (e) { /* not JSON */ }
      if (!r.ok || !d || d.ok === false) throw new Error((d && d.error) || 'could not load session notes (' + r.status + ')');
      if (page === 1) assignments = d.assignments || [];
      const batch = d.recentSessionNotes || [];
      batch.forEach(n => { if (n && n.id && !seen[n.id]) { seen[n.id] = 1; notes.push(n); } });
      const pg = d.sessionNotePagination || {};
      ui.update('Loading your session notes… ' + notes.length + (pg.total ? ' of ' + pg.total : ''));
      if (!batch.length || !pg.hasMore || page >= (pg.pageCount || 1)) break;
    }

    // 2. group by client
    const clients = new Map();
    assignments.forEach(a => {
      const c = a && a.client;
      if (c && c.id) clients.set(c.id, { id: c.id, name: clean([c.firstName, c.lastName].join(' ')) || 'Client', notes: [] });
    });
    notes.forEach(n => {
      const id = n.peerServiceClientId || n.clientName;
      if (!clients.has(id)) clients.set(id, { id: id, name: clean(n.clientName) || 'Client', notes: [] });
      const c = clients.get(id);
      if (n.clientName) c.name = clean(n.clientName);
      if (n.clientDateOfBirth) c.dob = n.clientDateOfBirth;
      c.notes.push(n);
    });
    const list = [...clients.values()].sort((a, b) => a.name.localeCompare(b.name));
    if (!list.length) { ui.update('No clients or session notes found on this account.', 'bad'); return; }
    list.forEach(c => c.notes.sort((a, b) =>
      (b.sessionDate || '').localeCompare(a.sessionDate || '') || (b.sessionStartMinutes || 0) - (a.sessionStartMinutes || 0)));
    const nameCount = {};
    list.forEach(c => { nameCount[c.name] = (nameCount[c.name] || 0) + 1; });
    ui.update(notes.length + ' session notes loaded.', 'dim');

    // 3. ask
    const choice = await askPortal(list, nameCount);
    if (!choice) { ui.log('Cancelled.', 'dim'); return; }
    prefs.set({ clientId: choice.client.id, count: choice.count, type: choice.type });

    // 4. download
    const client = choice.client;
    const typeLc = choice.type.toLowerCase();
    const matches = client.notes.filter(n =>
      !typeLc || (n.derivedEncounterTypeLabel || 'Peer Support').toLowerCase().includes(typeLc));
    ui.log(client.name + ': ' + matches.length + ' matching note' + (matches.length === 1 ? '' : 's') + '.');
    if (!matches.length) { ui.log('Nothing to download.', 'bad'); return; }

    let done = 0;
    for (const n of matches) {
      if (done >= choice.count) break;
      const when = usDate(n.sessionDate);
      if (n.canViewInSyncPdf === false) { ui.log(when + ' – skipped (no signed InSync PDF yet)', 'dim'); continue; }
      ui.log(when + ' – getting note from InSync…');
      try {
        const r = await fetch('/api/peer-services/insync-note-pdf' + (pdfParams.toString() ? '?' + pdfParams : ''), {
          method: 'POST', cache: 'no-store', credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ sessionNoteId: n.id })
        });
        const ct = (r.headers.get('content-type') || '').toLowerCase();
        if (!r.ok || ct.indexOf('application/pdf') < 0) {
          let code = '';
          try { const j = await r.json(); code = (j && (j.code || j.error)) || ''; } catch (e) { /* ignore */ }
          throw new Error(portalPdfError(r.status, code));
        }
        const buf = await r.arrayBuffer();
        if (!isPdf(buf)) throw new Error('InSync did not return a readable PDF');
        saveBlob(new Blob([buf], { type: 'application/pdf' }),
          client.name + ' - ' + (choice.type || 'InSync note') + ' - ' + (n.sessionDate || n.id));
        done++;
        ui.update(when + ' – downloaded ✔', 'ok');
        await sleep(900);
      } catch (e) {
        ui.update(when + ' – skipped (' + e.message + ')', 'dim');
      }
    }
    ui.log(done === choice.count
      ? 'Done – ' + done + ' PDF' + (done === 1 ? '' : 's') + ' downloaded.'
      : 'Finished – only ' + done + ' of ' + choice.count + ' PDFs could be downloaded.',
      done === choice.count ? 'ok' : 'bad');
  }

  function usDate(iso) {
    const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso || '');
    return m ? +m[2] + '/' + +m[3] + '/' + m[1] : (iso || '');
  }

  function portalPdfError(status, code) {
    if (status === 401) return 'portal session ended, sign in again';
    if (status === 403) return 'not available to your account';
    if (status === 404) return 'note no longer available';
    if (code === 'insync_note_unavailable') return 'no signed InSync PDF';
    if (code === 'insync_note_context_changed') return 'note changed, reload the page';
    return 'InSync error' + (status ? ' ' + status : '');
  }

  function askPortal(list, nameCount) {
    return new Promise(resolve => {
      const saved = prefs.get();
      const ov = document.createElement('div');
      ov.className = 'ov';
      ov.innerHTML =
        '<div class="card" role="dialog" aria-label="Download InSync notes">' +
        '<h2>Download InSync notes</h2><div class="sub">Saves the newest signed notes as PDFs.</div>' +
        '<label for="c">Client</label><select id="c"></select>' +
        '<div class="two"><div><label for="n">How many</label><input id="n" type="number" min="1" max="100"></div>' +
        '<div><label for="t">Visit type contains</label><input id="t" type="text"></div></div>' +
        '<div class="btns"><button id="x" type="button">Cancel</button><button id="go" class="go" type="button">Download</button></div></div>';
      const $c = ov.querySelector('#c'), $n = ov.querySelector('#n'), $t = ov.querySelector('#t'), $go = ov.querySelector('#go');
      const ph = document.createElement('option');
      ph.value = '';
      ph.textContent = 'Choose a client…';
      $c.appendChild(ph);
      list.forEach(c => {
        const o = document.createElement('option');
        o.value = c.id;
        const last = c.notes[0] ? ', last ' + usDate(c.notes[0].sessionDate) : '';
        const dob = nameCount[c.name] > 1 && c.dob ? ' (DOB ' + usDate(c.dob) + ')' : '';
        o.textContent = c.name + dob + '  –  ' + c.notes.length + ' note' + (c.notes.length === 1 ? '' : 's') + last;
        $c.appendChild(o);
      });
      if (list.length === 1) $c.value = list[0].id;
      else if (saved.clientId && list.some(c => c.id === saved.clientId)) $c.value = saved.clientId;
      $n.value = saved.count || HOW_MANY;
      $t.value = typeof saved.type === 'string' ? saved.type : VISIT_TYPE;
      const sync = () => { $go.disabled = !$c.value; };
      $c.onchange = sync;
      sync();
      const finish = val => { ov.remove(); resolve(val); };
      ov.querySelector('#x').onclick = () => finish(null);
      $go.onclick = () => {
        if (!$c.value) return;
        const count = Math.max(1, Math.min(100, parseInt($n.value, 10) || HOW_MANY));
        finish({ client: list.find(c => c.id === $c.value), count: count, type: $t.value.trim() });
      };
      ov.addEventListener('keydown', e => {
        if (e.key === 'Escape') finish(null);
        if (e.key === 'Enter' && !$go.disabled) $go.onclick();
        e.stopPropagation();
      });
      ui.root.appendChild(ov);
      ($c.value ? $go : $c).focus();
    });
  }

  /* =====================================================================
   * InSync (Facesheet)
   * ===================================================================== */
  async function runInSync() {
    const $ = window.jQuery;
    ui.panel(VISIT_TYPE + ' notes');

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
    const wanted = VISIT_TYPE.toLowerCase();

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
        const dm = (tds[0] ? tds[0].textContent : '').match(/(\d{1,2})\/(\d{1,2})\/(\d{4})/);
        rows.push({
          type: type,
          eid: m ? m[1] : null,
          pid: m ? m[2] : null,
          providerId: m ? m[5] : null,
          status: m ? +m[6] : null,
          inProgress: !!tr.querySelector('img[src*="encInprogress"]'),
          dateText: dm ? dm[0] : '',
          dateIso: dm ? dm[3] + '-' + ('0' + dm[1]).slice(-2) + '-' + ('0' + dm[2]).slice(-2) : ''
        });
      });
      return { rows: rows, total: total };
    }

    // 2-6. one encounter -> PDF blob
    async function getNotePdf(enc) {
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
      const r = await fetch(location.origin + u.pathname + u.search, { credentials: 'same-origin' });
      if (!r.ok) throw new Error('PDF download failed (' + r.status + ')');
      const buf = await r.arrayBuffer();
      if (!isPdf(buf)) throw new Error('response was not a PDF');
      return new Blob([buf], { type: 'application/pdf' });
    }

    ui.log('Reading encounter list…');
    let size = 50, list;
    for (;;) {
      list = await getEncounters(size);
      const hits = list.rows.filter(r => r.eid && r.type.toLowerCase().includes(wanted) && !r.inProgress);
      if (hits.length >= HOW_MANY + 2 || list.rows.length >= list.total || list.rows.length < size) break;
      size = Math.min(list.total || size * 4, size * 4);
    }
    const candidates = list.rows.filter(r => r.eid && r.type.toLowerCase().includes(wanted));
    if (!candidates.length) {
      ui.log('No "' + VISIT_TYPE + '" visits found for this patient.', 'bad');
      return;
    }

    let done = 0;
    for (const enc of candidates) {
      if (done >= HOW_MANY) break;
      if (enc.inProgress) { ui.log(enc.dateText + ' – skipped (in progress, not signed)', 'dim'); continue; }
      ui.log(enc.dateText + ' – getting note…');
      try {
        const blob = await getNotePdf(enc);
        saveBlob(blob, patient + ' - ' + VISIT_TYPE + ' - ' + (enc.dateIso || enc.eid));
        done++;
        ui.update(enc.dateText + ' – downloaded ✔', 'ok');
        await sleep(900);
      } catch (e) {
        ui.update(enc.dateText + ' – skipped (' + e.message + ')', 'dim');
      }
    }
    ui.log(done === HOW_MANY
      ? 'Done – ' + done + ' PDFs downloaded.'
      : 'Finished – only ' + done + ' of ' + HOW_MANY + ' PDFs could be downloaded.',
      done === HOW_MANY ? 'ok' : 'bad');
  }
})();
