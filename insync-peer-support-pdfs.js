/*
 * InSync: download the last N "Peer Support" visit notes as PDFs.
 *
 * This file is loaded by a small bookmarklet, so any change committed here
 * is picked up the next time the bookmark is clicked (GitHub can take up to
 * ~5 minutes to serve the new version). Edit VISIT_TYPE / HOW_MANY below.
 *
 * Use: open a patient's Facesheet in InSync, then click the bookmark.
 *
 * Bookmark URL (loader - never needs to change):
 * javascript:(()=>{const e="insync-peer-support-pdfs.js",t=["https://raw.githubusercontent.com/mbprotheweb/published/main/"+e,"https://cdn.jsdelivr.net/gh/mbprotheweb/published@main/"+e],n=o=>{o>=t.length?alert("Could not load the Peer Support script from GitHub. It may be blocked by your internet filter."):fetch(t[o]+"?t="+Date.now(),{cache:"no-store"}).then(e=>{if(!e.ok)throw 0;return e.text()}).then(t=>{if(t.indexOf("FSEncounterReload")<0)throw 0;const n=document.createElement("script");n.textContent=t+"\n//# sourceURL="+e,document.documentElement.appendChild(n),n.remove()}).catch(()=>n(o+1))};n(0)})();
 *
 * Steps (the same calls InSync makes when you click the Encounter Note icon):
 *   1. Facesheet/FSEncounterReload        -> encounter list, newest first
 *   2. CommonFunctions/SetChartRestrictionSession (per encounter)
 *   3. EncounterNote/EncounterNote        -> note page settings
 *   4. EncounterNote/GetDefaultNote       -> default note + closed-note file path
 *   5. EncounterNote/LoadDefaultNote      -> viewer iframe with a temp PDF link
 *   6. GET the temp PDF and save it
 * In-progress (unsigned) encounters have no PDF yet, so they are skipped.
 */
(async () => {
  const VISIT_TYPE = 'Peer Support'; // visit types containing this text
  const HOW_MANY = 3;                // how many notes to download

  const $ = window.jQuery;
  if (!$ || !/facesheet/i.test(location.pathname)) {
    alert('Open a patient\'s Facesheet in InSync first, then click this bookmark again.');
    return;
  }
  if (window.__psNotesBusy) { alert('Already downloading, please wait.'); return; }
  window.__psNotesBusy = true;

  /* ---------- small status box ---------- */
  const box = document.createElement('div');
  box.style.cssText = 'position:fixed;top:12px;right:12px;z-index:2147483647;background:#fff;' +
    'border:2px solid #2a6ebb;border-radius:8px;padding:10px 14px;font:13px Arial,sans-serif;' +
    'color:#222;box-shadow:0 4px 14px rgba(0,0,0,.25);max-width:380px;line-height:1.45';
  box.innerHTML = '<div style="font-weight:bold;margin-bottom:4px">' + VISIT_TYPE +
    ' notes <span style="float:right;cursor:pointer;margin-left:12px" title="Close">✕</span></div><div></div>';
  box.querySelector('span').onclick = () => box.remove();
  const logEl = box.lastChild;
  document.body.appendChild(box);
  const log = (msg, color) => {
    const d = document.createElement('div');
    d.textContent = msg;
    if (color) d.style.color = color;
    logEl.appendChild(d);
  };

  /* ---------- helpers ---------- */
  const base = (window.BaseURL || (location.origin + '/')).replace(/\/?$/, '/');
  const post = (path, data, opts) => new Promise((resolve, reject) => {
    $.ajax(Object.assign({ type: 'POST', url: base + path, data: data }, opts || {}))
      .done(resolve)
      .fail((xhr, status) => reject(new Error(path.split('?')[0] + ' failed (' + (xhr.status || status) + ')')));
  });
  const postJSON = (path, obj) => post(path, JSON.stringify(obj),
    { contentType: 'application/json; charset=utf-8', dataType: 'json' });
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const hidden = (html, id, dflt) => {
    const m = html.match(new RegExp('id="' + id + '"[^>]*?value="([^"]*)"'));
    return m ? m[1] : dflt;
  };
  const clean = s => (s || '').replace(/[\\/:*?"<>|]+/g, '').replace(/\s+/g, ' ').trim();

  const ribbon = document.querySelector('#divPatientRibbonPatientInfo span');
  const patient = clean(ribbon ? ribbon.textContent : '') || 'Patient';
  const wanted = VISIT_TYPE.toLowerCase();

  /* ---------- 1. encounter list ---------- */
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

  /* ---------- 2-6. one encounter -> PDF blob ---------- */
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
    const sameOrigin = location.origin + u.pathname + u.search;

    const r = await fetch(sameOrigin, { credentials: 'same-origin' });
    if (!r.ok) throw new Error('PDF download failed (' + r.status + ')');
    const buf = await r.arrayBuffer();
    const head = new Uint8Array(buf, 0, Math.min(4, buf.byteLength));
    if (head.length < 4 || head[0] !== 37 || head[1] !== 80 || head[2] !== 68 || head[3] !== 70) {
      throw new Error('response was not a PDF');
    }
    return new Blob([buf], { type: 'application/pdf' });
  }

  function saveBlob(blob, name) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }

  /* ---------- main ---------- */
  try {
    log('Reading encounter list…');
    let size = 50, list;
    for (;;) {
      list = await getEncounters(size);
      const hits = list.rows.filter(r => r.eid && r.type.toLowerCase().includes(wanted) && !r.inProgress);
      if (hits.length >= HOW_MANY + 2 || list.rows.length >= list.total || list.rows.length < size) break;
      size = Math.min(list.total || size * 4, size * 4);
    }
    const candidates = list.rows.filter(r => r.eid && r.type.toLowerCase().includes(wanted));
    if (!candidates.length) {
      log('No "' + VISIT_TYPE + '" visits found for this patient.', '#b00');
      return;
    }

    const usedNames = {};
    let done = 0;
    for (const enc of candidates) {
      if (done >= HOW_MANY) break;
      if (enc.inProgress) { log(enc.dateText + ' – skipped (in progress, not signed)', '#888'); continue; }
      log(enc.dateText + ' – getting note…');
      try {
        const blob = await getNotePdf(enc);
        let name = patient + ' - ' + VISIT_TYPE + ' - ' + (enc.dateIso || enc.eid);
        usedNames[name] = (usedNames[name] || 0) + 1;
        if (usedNames[name] > 1) name += ' (' + usedNames[name] + ')';
        saveBlob(blob, name + '.pdf');
        done++;
        logEl.lastChild.textContent = enc.dateText + ' – downloaded ✔';
        logEl.lastChild.style.color = '#1a7f37';
        await sleep(900);
      } catch (e) {
        logEl.lastChild.textContent = enc.dateText + ' – skipped (' + e.message + ')';
        logEl.lastChild.style.color = '#888';
      }
    }
    log(done === HOW_MANY
      ? 'Done – ' + done + ' PDFs downloaded.'
      : 'Finished – only ' + done + ' of ' + HOW_MANY + ' PDFs could be downloaded.',
      done === HOW_MANY ? '#1a7f37' : '#b00');
  } catch (e) {
    log('Error: ' + e.message, '#b00');
    console.error(e);
  } finally {
    window.__psNotesBusy = false;
  }
})();
