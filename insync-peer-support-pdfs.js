/*
 * Download the last N "Peer Support" InSync notes as PDFs.
 * Works on two sites:
 *
 *   InSync (*.insynchcs.com) - open a patient's Facesheet, click the bookmark.
 *     Downloads that patient's last HOW_MANY notes of VISIT_TYPE.
 *
 *   Serenity Ops Portal (portal.linksnetwork.com) - open the Peer Report page,
 *     click the bookmark. No questions: for every client card that says
 *     "Reporting available", it downloads that client's last HOW_MANY notes of
 *     VISIT_TYPE, taken from the session notes already loaded on the page.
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
 *   3. POST /api/peer-services/insync-note-pdf {sessionNoteId} for each note
 *      (the same call the "View InSync note" button makes). Each takes ~20 s
 *      because the portal fetches it from InSync, so up to PORTAL_AT_ONCE run
 *      at the same time. Failures that might be temporary are retried one at a
 *      time; notes with no signed InSync PDF are replaced by the next older one.
 */
(async () => {
  /* ===== Settings ===== */
  const VISIT_TYPE = 'Peer Support'; // visit types containing this text
  const HOW_MANY = 3;                // how many notes per patient / client
  const PORTAL_AT_ONCE = 6;          // portal: PDFs requested at the same time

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
    return { panel, log, set, group };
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
    const notes = [], seen = {};
    document.querySelectorAll('ul[aria-label="Session notes"] > li, table tbody tr').forEach(el => {
      const n = findInSubtree(el, isNote);
      if (n && !seen[n.id]) { seen[n.id] = 1; notes.push(n); }
    });
    if (!notes.length) { ui.log('No session notes found on the page.', 'bad'); return; }
    notes.sort((a, b) =>
      (b.sessionDate || '').localeCompare(a.sessionDate || '') || (b.sessionStartMinutes || 0) - (a.sessionStartMinutes || 0));
    ui.log(clients.length + ' client' + (clients.length === 1 ? '' : 's') + ' with reporting available, ' +
      notes.length + ' notes loaded on the page. Getting the PDFs from InSync (about 20 seconds)…', 'dim');

    const cur = new URLSearchParams(location.search);
    const pdfParams = new URLSearchParams();
    ['viewAsPeerId', 'asRole'].forEach(k => { if (cur.get(k)) pdfParams.set(k, cur.get(k)); });

    // 3. per client: newest notes first; fetch HOW_MANY, replacing ones that fail
    const plans = clients.map(c => ({
      c: c,
      g: ui.group(c.name),
      got: 0,
      retry: [],
      queue: notes.filter(n =>
        (c.id ? n.peerServiceClientId === c.id : clean(n.clientName).toLowerCase() === c.name.toLowerCase()) &&
        (n.derivedEncounterTypeLabel || 'Peer Support').toLowerCase().includes(wanted))
    }));
    const nextNote = p => {
      while (p.queue.length) {
        const n = p.queue.shift();
        if (n.canViewInSyncPdf === false) { p.g.log(usDate(n.sessionDate) + ' – skipped (no signed InSync PDF yet)', 'dim'); continue; }
        return n;
      }
      return null;
    };

    // Progress per note, kept apart from the page's own note objects.
    const st = new Map();
    const stOf = n => { if (!st.has(n.id)) st.set(n.id, {}); return st.get(n.id); };

    async function getPdf(p, n) {
      const when = usDate(n.sessionDate);
      const s = stOf(n);
      if (!s.line) s.line = p.g.log(when + ' – getting note from InSync…');
      else ui.set(s.line, when + ' – trying again…');
      let r;
      try {
        r = await fetch('/api/peer-services/insync-note-pdf' + (pdfParams.toString() ? '?' + pdfParams : ''), {
          method: 'POST', cache: 'no-store', credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ sessionNoteId: n.id })
        });
      } catch (e) {
        return fail(p, n, 'network error', true);
      }
      const ct = (r.headers.get('content-type') || '').toLowerCase();
      if (!r.ok || ct.indexOf('application/pdf') < 0) {
        let code = '';
        try { const j = await r.json(); code = (j && (j.code || j.error)) || ''; } catch (e) { /* ignore */ }
        const final = r.status === 401 || r.status === 403 || r.status === 404 ||
          code === 'insync_note_unavailable' || code === 'insync_note_context_changed';
        return fail(p, n, portalPdfError(r.status, code), !final);
      }
      const buf = await r.arrayBuffer();
      if (!isPdf(buf)) return fail(p, n, 'InSync did not return a readable PDF', true);
      p.got++;
      const dup = await sameAs(buf, p.c.name + ' ' + when);
      saveBlob(new Blob([buf], { type: 'application/pdf' }), p.c.name + ' - ' + VISIT_TYPE + ' - ' + (n.sessionDate || n.id));
      ui.set(s.line, when + ' – downloaded ✔' + (dup ? '  ⚠ same file as ' + dup + ', check it' : ''), dup ? 'warn' : 'ok');
    }
    function fail(p, n, msg, mayRetry) {
      const s = stOf(n);
      if (mayRetry && !s.retried) {
        s.retried = true;
        p.retry.push(n);
        ui.set(s.line, usDate(n.sessionDate) + ' – will try again (' + msg + ')', 'dim');
        return 'retry';
      }
      ui.set(s.line, usDate(n.sessionDate) + ' – skipped (' + msg + ')', 'dim');
      return 'skip';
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
        if (await getPdf(j.p, j.n) === 'retry') retries++;
      });
      oneAtATime = retries > 0;
    }
    await saveChain;

    let total = 0, short = 0;
    plans.forEach(p => {
      total += p.got;
      if (p.got < HOW_MANY) { short++; p.g.log('Only ' + p.got + ' of ' + HOW_MANY + ' in the notes loaded on the page.', 'bad'); }
    });
    const secs = Math.round((Date.now() - t0) / 1000);
    ui.log(short
      ? 'Finished in ' + secs + ' s – ' + total + ' PDFs. To reach older notes, choose a bigger "Per page" under Session Notes and run it again.'
      : 'Done in ' + secs + ' s – ' + total + ' PDFs downloaded (' + HOW_MANY + ' per client).',
      short ? 'bad' : 'ok');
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

  /* =====================================================================
   * InSync (Facesheet)
   * ===================================================================== */
  async function runInSync() {
    const $ = window.jQuery;
    ui.panel(VISIT_TYPE + ' notes');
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
    async function downloadPdf(enc, url, line) {
      try {
        const r = await fetch(url, { credentials: 'same-origin' });
        if (!r.ok) throw new Error('PDF download failed (' + r.status + ')');
        const buf = await r.arrayBuffer();
        if (!isPdf(buf)) throw new Error('response was not a PDF');
        const dup = await sameAs(buf, enc.dateText);
        saveBlob(new Blob([buf], { type: 'application/pdf' }), patient + ' - ' + VISIT_TYPE + ' - ' + (enc.dateIso || enc.eid));
        ui.set(line, enc.dateText + ' – downloaded ✔' + (dup ? '  ⚠ same file as ' + dup + ', check it' : ''), dup ? 'warn' : 'ok');
        return true;
      } catch (e) {
        ui.set(line, enc.dateText + ' – skipped (' + e.message + ')', 'dim');
        return false;
      }
    }

    ui.log('Reading encounter list…');
    let size = 20, list;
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

    let done = 0, idx = 0;
    while (done < HOW_MANY && idx < candidates.length) {
      const downloads = [];
      while (done + downloads.length < HOW_MANY && idx < candidates.length) {
        const enc = candidates[idx++];
        if (enc.inProgress) { ui.log(enc.dateText + ' – skipped (in progress, not signed)', 'dim'); continue; }
        const line = ui.log(enc.dateText + ' – getting note…');
        try {
          const url = await getNotePdfUrl(enc);
          ui.set(line, enc.dateText + ' – downloading…');
          downloads.push(downloadPdf(enc, url, line));
        } catch (e) {
          ui.set(line, enc.dateText + ' – skipped (' + e.message + ')', 'dim');
        }
      }
      done += (await Promise.all(downloads)).filter(Boolean).length;
      if (!downloads.length) break;
    }
    await saveChain;
    const secs = Math.round((Date.now() - t0) / 1000);
    ui.log(done === HOW_MANY
      ? 'Done in ' + secs + ' s – ' + done + ' PDFs downloaded.'
      : 'Finished – only ' + done + ' of ' + HOW_MANY + ' PDFs could be downloaded.',
      done === HOW_MANY ? 'ok' : 'bad');
  }
})();
