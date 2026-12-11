const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const call = (m, ...a) => window.api.call(m, ...a);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// ---------------------------------------------------------------- drive labels
// The backend's `where` is often just a root ("E:") with the volume label dropped.
// Enrich it from the connected-drives list so the label you must physically find
// ("DD-FOR-VAT-MD1-LTO-015", "HD 2026") is the biggest, brightest thing on screen.
const normRoot = (p) => String(p || '').replace(/\//g, '\\').replace(/\\{2,}/g, '\\').replace(/\\+$/, '').toLowerCase();
function driveInfoFor(pathOrWhere) {
  const drives = S?.status?.drives?.drives || [];
  const v = String(pathOrWhere || '');
  if (!v) return null;
  const nv = normRoot(v);
  return drives.find((d) => normRoot(d.root) && (nv === normRoot(d.root) || nv.startsWith(normRoot(d.root) + '\\')))
    || drives.find((d) => d.label && (d.label === v || v === `Tape ${d.label}`))
    || drives.find((d) => normRoot(d.root).split('\\').pop() === nv)
    || null;
}
// o: { where, path, tape, offline, network, sub } -> prominent, wrapping, full label.
function driveLabelHtml(o = {}, compact = false) {
  const info = driveInfoFor(o.path || o.where);
  const tape = o.tape || (info?.tape ? info.label || info.root : '') || (/^Tape\s+/i.test(o.where || '') ? String(o.where).replace(/^Tape\s+/i, '') : '');
  const network = o.network ?? info?.network;
  let name = (info?.label && !tape ? info.label : '') || o.where || (info ? info.root : '') || '';
  if (!name && o.path) { // derive the volume, never print the whole path as the label
    const pth = String(o.path);
    name = /^\/Volumes\/([^/]+)/.exec(pth)?.[1]
      || /^\\\\([^\\]+\\[^\\]+)/.exec(pth)?.[1]
      || /^[A-Za-z]:/.exec(pth)?.[0]
      || pth.split(/[\\/]/).filter(Boolean)[0] || 'Unknown drive';
  }
  if (!name) name = 'Unknown drive';
  name = String(name).replace(/[\\/]+$/, '');
  if (tape) name = tape;
  else if (/^[A-Za-z]:$/.test(name)) name = `Drive ${name}`;
  const root = info?.root ? String(info.root).replace(/[\\/]+$/, '') : (/^[A-Za-z]:$/.test(String(o.where || '')) ? o.where : '');
  const kind = tape ? 'tape' : network ? 'nas' : 'disk';
  const icon = tape ? '📼' : network ? '🗄' : '💽';
  const kindWord = tape ? (o.offline ? 'LTO tape · not loaded' : 'LTO tape') : network ? 'NAS share' : 'Hard drive';
  const subParts = [kindWord, root && root.toLowerCase() !== name.toLowerCase() && !name.includes(root) ? root : '', o.sub || ''].filter(Boolean);
  const full = [name, ...subParts, o.path || ''].filter(Boolean).join(' · ');
  return `<span class="drive-label ${kind}${o.offline ? ' offline' : ''}${compact ? ' compact' : ''}" title="${esc(full)}"><span class="dl-ic" aria-hidden="true">${icon}</span><span class="dl-main"><span class="dl-name">${esc(name)}</span><span class="dl-sub">${esc(subParts.join(' · '))}</span></span></span>`;
}
// "Vatsalya Bkp Device: HDD 123 · Amba Video Bkp Device: LTO 45" -> labelled chips,
// device value big/bold; also accepts row.locations [{label, value}].
function backupChipsHtml(backups) {
  const pairs = Array.isArray(backups)
    ? backups.map((l) => [String(l.label || '').replace(/\s*backup$/i, ''), l.value])
    : String(backups || '').split(' · ').map((part) => { const i = part.indexOf(': '); return i > 0 ? [part.slice(0, i), part.slice(i + 2)] : ['', part]; });
  const shown = pairs.filter(([, v]) => v);
  if (!shown.length) return '';
  return `<div class="backup-chips" aria-label="Catalogue backup locations">${shown.map(([k, v]) => `<span class="backup-chip" title="${esc(k ? `${k}: ${v}` : v)}">${k ? `<span class="bk-k">${esc(k)}</span>` : ''}<span class="bk-v">${esc(v)}</span></span>`).join('')}</div>`;
}
// Plain-language confidence instead of cryptic why-codes.
function confidenceOf(r) {
  const why = r.why || [];
  if (why.includes('id') || why.some((w) => /^episode /.test(w))) return ['strong', 'Exact match'];
  if (why.some((w) => /^folder /.test(w)) || (r.score || 0) >= 70) return ['strong', 'Very likely'];
  if ((r.score || 0) >= 30 || why.length) return ['good', 'Likely'];
  return ['possible', 'Possible — check'];
}
function whyText(r) {
  const parts = (r.why || []).map((w) => w === 'id' ? 'same ID' : /^folder /.test(w) ? `folder ${w.slice(7)}` : /^episode /.test(w) ? w : /^\d{4}/.test(w) ? `date ${w}` : w);
  return parts.length ? `Matched: ${[...new Set(parts)].join(', ')}` : 'Matched the words you typed';
}
const validEmail = (v) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(v || '').trim());
function fieldError(input, msg) {
  if (!input) { toast(msg, true); return false; }
  input.setAttribute('aria-invalid', 'true');
  let e = input.parentElement?.querySelector('.field-error');
  if (!e) { e = document.createElement('div'); e.className = 'field-error'; e.setAttribute('role', 'alert'); input.after(e); }
  e.textContent = msg; input.focus(); input.select?.();
  input.addEventListener('input', () => { input.removeAttribute('aria-invalid'); e.remove(); }, { once: true });
  return false;
}
const announce = (t) => { const el = $('#live'); if (el) el.textContent = t; };

const fileUrl = (p) => 'file:///' + p.replace(/\\/g, '/').split('/').map(encodeURIComponent).join('/').replace(/^([A-Za-z])%3A/, '$1:');

function bytes(n) {
  const u = ['B', 'KB', 'MB', 'GB', 'TB']; let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${n.toFixed(i ? 1 : 0)} ${u[i]}`;
}
function dur(s) {
  if (!isFinite(s) || s < 0) return '—';
  s = Math.round(s);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
  return h ? `${h}h ${m}m` : m ? `${m}m ${s % 60}s` : `${s}s`;
}
function ago(t) {
  const m = Math.round((Date.now() - t) / 60000);
  if (m < 1) return 'now'; if (m < 60) return `${m}m`; if (m < 1440) return `${Math.round(m / 60)}h`;
  return new Date(t).toLocaleDateString();
}
function toast(text, bad) {
  const d = document.createElement('div');
  d.textContent = text; if (bad) d.className = 'bad'; d.setAttribute('role', bad ? 'alert' : 'status');
  $('#toast').append(d); setTimeout(() => d.remove(), bad ? 7000 : 3500);
}
async function run(fn, okText) {
  try { const r = await fn(); if (okText) toast(okText); return r; }
  catch (e) { toast(String(e.message || e).replace(/^Error invoking remote method 'call': (Error: )?/, ''), true); }
}

// Send outcomes: only 'sent' is sent. Everything else is said plainly, so a
// toast never claims "Sent" for an opened/tap-to-send/ambiguous message.
const SEND_STATE = {
  sent: 'Sent', queued: 'Queued to send', sending: 'Sending…',
  'opened-unconfirmed': 'Opened on the phone — not confirmed sent (tap Send there, then mark it sent)',
  'tap-to-send-pending': 'Waiting for tap-to-send on the phone — not sent yet',
  ambiguous: 'Not confirmed: check whether it went before trying again',
  failed: 'Message did not go', cancelled: 'Message cancelled', pending: 'Not confirmed sent',
};
const SEND_SHORT = {
  sent: 'told', queued: 'queued', sending: 'sending',
  'opened-unconfirmed': 'opened, not confirmed', 'tap-to-send-pending': 'tap-to-send waiting',
  ambiguous: 'not confirmed', failed: 'not told', cancelled: 'cancelled',
};
const sendLine = (x) => `${x.to || ''}: ${x.status === 'sent' || x.sent || x.ok && !x.status ? 'sent' : SEND_STATE[x.status || x.state] || x.status || 'not confirmed'}${x.error ? ` — ${x.error}` : ''}`;
function toastSendResults(results) {
  const list = [].concat(results || []);
  if (!list.length) return;
  toast(list.map(sendLine).join('\n'), list.some((x) => !(x.status === 'sent' || x.sent)));
}

let S = null;
let page = localStorage.getItem('page') || 'queue';
let openJobs = new Set();
let reqFilter = 'open';
let selReq = null;
const reqTabs = {}; // request id -> 'checklist' | 'matches', the tab last chosen on it
const ticked = new Set(); // requests ticked for "Not a request"


// ---------------------------------------------------------------- preserve UI state
// Queue/request/status pushes rebuild regions; never wipe what is being typed,
// ticked, focused or scrolled. Capture before a render, restore after it.
const PRESERVE_IDS = ['f-q', 'f-filter', 'rd-q', 'cl-text', 'cl-dest', 'cl-auto', 'wa-test-chat',
  'r-search', 'r-sort', 'r-channel', 'r-age', 'nr-name', 'nr-ch', 'nr-addr', 'nr-text',
  'j-dest', 'j-name', 'j-ch', 'j-to', 'j-msg', 'j-auto', 'rp-ch', 'rp-to', 'rp-text', 'ask-text'];
let preserving = 0;
const dirtyFields = new Set(); let rowsTouched = false;
document.addEventListener('input', (e) => { if (PRESERVE_IDS.includes(e.target.id)) dirtyFields.add(e.target.id); }, true);
document.addEventListener('change', (e) => {
  if (PRESERVE_IDS.includes(e.target.id)) dirtyFields.add(e.target.id);
  if (e.target.matches?.('#rd-matches input[data-row]')) rowsTouched = true;
}, true);
let lastSelReq = null;
function captureUi() {
  if (typeof selReq !== 'undefined' && selReq !== lastSelReq) {
    lastSelReq = selReq; rowsTouched = false;
    for (const id of ['rd-q', 'cl-text', 'cl-dest', 'cl-auto']) dirtyFields.delete(id);
  }
  const fields = {};
  for (const id of PRESERVE_IDS) {
    const el = document.getElementById(id);
    if (el && dirtyFields.has(id)) fields[id] = el.type === 'checkbox' ? { checked: el.checked } : { value: el.value };
  }
  const rows = $$('#rd-matches input[data-row]').filter((c) => c.checked).map((c) => c.dataset.row);
  const ae = document.activeElement;
  const focus = ae && PRESERVE_IDS.includes(ae.id)
    ? { id: ae.id, start: ae.selectionStart, end: ae.selectionEnd } : null;
  const scroll = {};
  for (const sel of ['main', '#r-list', '.reswrap', '.files', '.msg']) {
    $$(sel).forEach((el, i) => { if (el.scrollTop) scroll[`${sel}:${i}`] = el.scrollTop; });
  }
  return { fields, rows, focus, scroll, hadRows: rowsTouched && !!$('#rd-matches input[data-row]') };
}
function restoreUi(cap) {
  if (!cap) return;
  for (const [id, v] of Object.entries(cap.fields)) {
    const el = document.getElementById(id);
    if (!el) continue;
    if ('checked' in v) { if (el.type === 'checkbox') el.checked = v.checked; }
    else if (el.value !== v.value) el.value = v.value;
  }
  if (cap.hadRows && $('#rd-matches input[data-row]')) {
    $$('#rd-matches input[data-row]').forEach((c) => { c.checked = cap.rows.includes(c.dataset.row); });
  }
  for (const [key, top] of Object.entries(cap.scroll)) {
    const i = +key.split(':').pop(); const sel = key.slice(0, key.lastIndexOf(':'));
    const el = $$(sel)[i]; if (el) el.scrollTop = top;
  }
  if (cap.focus) {
    const el = document.getElementById(cap.focus.id);
    if (el && document.activeElement !== el) {
      el.focus({ preventScroll: true });
      try { el.setSelectionRange(cap.focus.start, cap.focus.end); } catch { /* select/number inputs */ }
    }
  }
}
function withPreserved(fn) {
  if (preserving) return fn();
  const cap = captureUi(); preserving++;
  try { return fn(); } finally { preserving--; restoreUi(cap); }
}

// ---------------------------------------------------------------- navigation
function go(p) {
  page = p; localStorage.setItem('page', p);
  $$('.nav').forEach((b) => b.classList.toggle('active', b.dataset.page === p));
  $$('.page').forEach((s) => s.classList.toggle('active', s.id === `page-${p}`));
  render();
}
$$('.nav').forEach((b) => b.onclick = () => go(b.dataset.page));

// ---------------------------------------------------------------- queue
const STATUS = {
  queued: ['Queued', ''], held: ['On hold', 'warn'], running: ['Copying', 'info'], done: ['Done', 'ok'],
  failed: ['Errors', 'bad'], cancelled: ['Cancelled', ''],
};
const FSTATUS = { pending: '', copying: 'info', verifying: 'info', done: 'ok', skipped: 'warn', failed: 'bad', removed: '' };

function renderQueue() { return withPreserved(renderQueueInner); }
function renderQueueInner() {
  const q = S.queue;
  $('#q-pause').textContent = q.paused ? 'Resume' : 'Pause';
  $('#q-pause').classList.toggle('primary', q.paused);
  const run = q.jobs.find((j) => j.status === 'running');
  const now = $('#q-now');
  if (run && q.current) {
    const c = q.current;
    const filePct = c.size ? (c.fileDone / c.size) * 100 : 100;
    const totPct = run.bytesTotal ? (run.bytesDone / run.bytesTotal) * 100 : 0;
    const eta = c.speed ? (run.bytesTotal - run.bytesDone) / c.speed : NaN;
    now.style.display = '';
    now.innerHTML = `
      <div class="row" style="justify-content:space-between">
        <div class="file">${c.phase === 'verifying' ? 'Verifying' : 'Copying'}: ${esc(c.file)}</div>
        <div class="row"><button class="btn sm" data-a="skip">Skip file</button></div>
      </div>
      <div class="bar thin ${q.paused ? 'paused' : ''}"><div style="width:${c.phase === 'verifying' ? 100 : filePct}%"></div></div>
      <div class="small">${run.name ? esc(run.name) : ''} — ${run.done + run.skipped} of ${run.count} files</div>
      <div class="bar ${q.paused ? 'paused' : ''}"><div style="width:${totPct}%"></div></div>
      <div class="stats"><span>${totPct.toFixed(1)}%</span><span>${bytes(run.bytesDone)} of ${bytes(run.bytesTotal)}</span>
        <span>${c.speed ? bytes(c.speed) + '/s' : ''}</span><span>${q.paused ? 'Paused' : 'Remaining ' + dur(eta)}</span>
        <span>→ ${esc(run.dest)}</span></div>`;
  } else {
    now.style.display = q.jobs.length ? 'none' : '';
    now.innerHTML = `<div class="empty">Nothing copying. Drop files here, use <b>+ New copy</b>, or right-click in Explorer → Send to → AV Courier.</div>`;
  }

  $('#q-jobs').innerHTML = q.jobs.map((j, idx) => {
    const [label, cls] = STATUS[j.status] || [j.status, ''];
    const pct = j.bytesTotal ? (j.bytesDone / j.bytesTotal) * 100 : 0;
    const who = (j.notify || []).map((n) => `<span class="chip">${n.channel === 'whatsapp' ? 'WA' : '✉'} ${esc(n.name)}</span>`).join('');
    const told = (j.notified || []).map((n) => {
      const status = n.status || n.state || (n.ok || n.sent ? 'sent' : 'failed');
      const st = SEND_SHORT[status] || status;
      return `<span class="badge ${status === 'sent' ? 'ok' : 'warn'}" title="${esc(n.error || SEND_STATE[status] || st)}">${esc(st)}: ${esc(n.to)}</span>`;
    }).join(' ');
    const open = openJobs.has(j.id);
    return `<div class="job ${j.status}" data-id="${j.id}">
      <div class="job-head" data-a="toggle">
        <div class="row"><span class="name">${esc(j.name)}</span><span class="badge ${cls}">${label}</span>${j.autoSend === false && j.notify?.length ? '<span class="badge">manual notify</span>' : ''}</div>
        <div class="acts">
          ${idx > 0 ? '<button class="btn sm ghost" data-a="up" aria-label="Move job up" title="Move up">▲</button>' : ''}
          ${idx < q.jobs.length - 1 ? '<button class="btn sm ghost" data-a="down" aria-label="Move job down" title="Move down">▼</button>' : ''}
          <button class="btn sm" data-a="add" title="Add files to this job">+ Files</button>
          ${j.status === 'queued' ? '<button class="btn sm" data-a="hold">Hold</button>' : ''}
          ${j.status === 'held' ? `<button class="btn sm ${j.holdReason ? 'primary' : ''}" data-a="unhold" title="${esc(j.holdReason || '')}">${j.holdReason ? 'Tape ready — start' : 'Release'}</button>` : ''}
          ${j.status === 'running' ? '<button class="btn sm danger" data-a="cancel">Cancel</button>' : ''}
          ${j.failed ? '<button class="btn sm" data-a="retry">Retry failed</button>' : ''}
          ${['done', 'failed'].includes(j.status) && j.notify?.length ? '<button class="btn sm" data-a="notify">Notify now</button>' : ''}
          ${j.report ? '<button class="btn sm ghost" data-a="report">Report</button>' : ''}
          <button class="btn sm ghost" data-a="dest" aria-label="Open destination folder" title="Open destination">📂</button>
          <button class="btn sm ghost danger" data-a="remove" aria-label="Remove job from queue" title="Remove from queue">✕</button>
        </div>
        <div class="small">${j.needsScan ? `${j.sources.length} item(s), files listed when the tape is ready` : `${j.count} files · ${bytes(j.bytesTotal)}`} → ${esc(j.dest)}${j.holdReason ? ` · <span style="color:var(--warn)">⏸ ${esc(j.holdReason)}</span>` : ''}${j.error ? ` · <span style="color:var(--bad)">${esc(j.error)}</span>` : ''}${j.failed ? ` · ${j.failed} failed` : ''}${j.skipped ? ` · ${j.skipped} skipped` : ''}</div>
        <div><div class="bar thin ${j.status === 'done' ? 'ok' : ''}"><div style="width:${pct}%"></div></div><div class="chips">${who} ${told}</div></div>
      </div>
      ${open ? `<div class="files"><table>${j.files.map((f, i) => `<tr class="${f.status}">
        <td class="st"><span class="badge ${FSTATUS[f.status] || ''}">${f.status}</span></td>
        <td title="${esc(f.src)}">${esc(f.rel)}</td><td>${bytes(f.size)}</td>
        <td class="small">${esc(f.error || f.note || (f.verified ? 'verified' : ''))}</td>
        <td>${['pending', 'failed', 'skipped', 'copying', 'verifying'].includes(f.status) ? `<button class="btn sm ghost" data-a="rmfile" data-i="${i}" aria-label="Remove ${esc(f.rel)} from this job" title="Remove from this job">✕</button>` : ''}</td></tr>`).join('')}</table></div>` : ''}
    </div>`;
  }).join('');
  const waiting = q.jobs.filter((j) => ['queued', 'running'].includes(j.status)).length;
  $('#nav-queue').textContent = waiting || '';
}

$('#q-now').onclick = (e) => { if (e.target.dataset.a === 'skip') call('skip'); };
$('#q-jobs').onclick = async (e) => {
  const a = e.target.closest('[data-a]')?.dataset.a;
  const id = e.target.closest('.job')?.dataset.id;
  if (!a || !id) return;
  const j = S.queue.jobs.find((x) => x.id === id);
  if (a === 'toggle') { openJobs.has(id) ? openJobs.delete(id) : openJobs.add(id); return renderQueue(); }
  e.stopPropagation();
  if (a === 'up') call('moveJob', id, -1);
  if (a === 'down') call('moveJob', id, 1);
  if (a === 'hold') call('holdJob', id, true);
  if (a === 'unhold' && (!j.holdReason || confirm(`${j.holdReason}\n\nIs the tape drive light steady now?`))) call('holdJob', id, false);
  if (a === 'cancel' && confirm(`Cancel copying ${j.name}? Files already copied stay.`)) call('cancelJob', id);
  if (a === 'retry') call('retryJob', id);
  if (a === 'remove' && (j.status !== 'running' || confirm(`Stop and remove ${j.name}?`))) call('removeJob', id);
  if (a === 'rmfile') call('removeFile', id, +e.target.dataset.i);
  if (a === 'dest') call('openPath', j.dest);
  if (a === 'report') call('reveal', j.report);
  if (a === 'notify') { const r = await run(() => call('notifyJob', id)); if (r) toastSendResults(r); refresh(); }
  if (a === 'add') {
    const kind = await choose('Add to this job', ['Files', 'Folders']);
    if (!kind) return;
    const p = await call('pick', kind === 'Files' ? 'files' : 'folder');
    if (p.length) run(() => call('addFiles', id, p), `Added ${p.length} item(s) to ${j.name}`);
  }
};
$('#q-pause').onclick = () => call(S.queue.paused ? 'resume' : 'pause');
$('#q-clear').onclick = () => call('clearFinished');
$('#q-new').onclick = () => newJob({});

// Drag and drop anywhere on the queue page; onto a job adds to that job.
let dragDepth = 0;
document.addEventListener('dragenter', (e) => { e.preventDefault(); if (++dragDepth === 1) document.body.classList.add('dragging'); });
document.addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; document.body.classList.remove('dragging'); } });
document.addEventListener('dragover', (e) => e.preventDefault());
document.addEventListener('drop', async (e) => {
  e.preventDefault(); dragDepth = 0; document.body.classList.remove('dragging');
  const files = [...e.dataTransfer.files];
  const paths = files.map((f) => window.api.pathFor(f)).filter(Boolean);
  if (page === 'requests') {
    // A spreadsheet onto an open request adds to it; anywhere else it starts a new request.
    const sheets = paths.filter(isSheetPath);
    if (sheets.length && selReq && e.target.closest('#r-detail')) return run(() => call('attachToRequest', selReq, sheets), 'Spreadsheet read into this request');
    const imgs = files.filter((f) => f.type.startsWith('image/'));
    if (imgs.length || sheets.length) return newRequest({ images: await Promise.all(imgs.map(readImage)), files: sheets });
  }
  if (!paths.length) return;
  const onJob = e.target.closest('.job')?.dataset.id;
  if (onJob) return run(() => call('addFiles', onJob, paths), `Added ${paths.length} item(s)`);
  if (page !== 'queue') go('queue');
  newJob({ sources: paths });
});
const isSheetPath = (p) => /\.(xlsx|xlsm|xls|xlsb|csv|ods)$/i.test(p);
const baseName = (p) => String(p).split(/[\\/]/).pop().replace(/^[0-9a-f]{8} /, '');
const readImage = (f) => new Promise((r) => { const fr = new FileReader(); fr.onload = () => r(fr.result); fr.readAsDataURL(f); });

window.api.on('add-files', (paths) => { go('queue'); newJob({ sources: paths }); });

// ---------------------------------------------------------------- dialogs
const dlg = $('#dlg');
function choose(title, options) {
  return new Promise((res) => {
    $('#dlg-body').innerHTML = `<h2>${esc(title)}</h2><div class="dlg-actions">${options.map((o) => `<button class="btn" value="${esc(o)}">${esc(o)}</button>`).join('')}<button class="btn ghost" value="">Cancel</button></div>`;
    dlg.onclose = () => res(dlg.returnValue || null);
    dlg.showModal();
  });
}

function recipientChip(r, i) {
  return `<span class="chip">${r.channel === 'whatsapp' ? 'WhatsApp' : 'Email'}: ${esc(r.name)}${r.address ? ` &lt;${esc(r.address)}&gt;` : ''}<button type="button" data-rm="${i}" aria-label="Remove ${esc(r.name)}">✕</button></span>`;
}

// A WhatsApp chat found (or not) in WhatsApp's search, before anything is sent to it.
function checkedChip(r, i) {
  const c = r.check || {};
  const mark = r.channel !== 'whatsapp' ? '' : c.state === 'checking' ? '<span class="muted">checking…</span>'
    : c.state === 'ok' ? '<span class="ok-t" title="Found in WhatsApp: the message will go to this chat">✓ found</span>'
    : c.state === 'missing' ? '<span class="bad-t" title="WhatsApp has no chat with exactly this name">✗ not found</span>'
    : c.state === 'unknown' ? `<span class="warn-t" title="${esc(c.why || '')}">not checked</span>` : '';
  const alt = c.state === 'missing' && c.similar?.length ? `<div class="small">Did you mean ${c.similar.map((x) => `<button type="button" class="btn sm ghost" data-use="${i}" data-name="${esc(x)}">${esc(x)}</button>`).join(' ')}</div>` : '';
  return `<span class="chip">${r.channel === 'whatsapp' ? 'WhatsApp' : 'Email'}: ${esc(r.name)}${r.address ? ` &lt;${esc(r.address)}&gt;` : ''} ${mark}<button type="button" data-rm="${i}" aria-label="Remove ${esc(r.name)}">✕</button></span>${alt}`;
}

// o: { sources, dest, name, notify, requestId, message }
async function newJob(o) {
  const st = { sources: o.sources || [], dest: o.dest || S.settings.recentDest[0] || '', notify: o.notify || [], autoSend: S.settings.notify.autoSend, chats: [], wa: '', checks: [], ch: 'whatsapp', to: '' };
  const body = $('#dlg-body');
  // The chats in WhatsApp's chat list, then people told before.
  const options = (ch) => ch === 'email'
    ? S.settings.contacts.filter((c) => c.address).map((c) => `<option value="${esc(c.address)}">${esc(c.name)}</option>`).join('')
    : [...st.chats.map((c) => `<option value="${esc(c.chat)}">${c.group ? 'Group' : 'Chat'}</option>`),
      ...S.settings.contacts.filter((c) => c.chat && !st.chats.some((x) => x.chat === c.chat)).map((c) => `<option value="${esc(c.chat)}">told before</option>`)].join('');
  let refreshPreflight = null;
  let preflightToken = 0;
  const drawWho = () => {
    $('#j-who').innerHTML = st.notify.map(checkedChip).join('') || '<span class="muted small">No one</span>';
    body.querySelectorAll('[data-rm]').forEach((b) => b.onclick = () => { st.notify.splice(+b.dataset.rm, 1); drawWho(); });
    body.querySelectorAll('[data-use]').forEach((b) => b.onclick = () => { const r = st.notify[+b.dataset.use]; r.name = r.chat = b.dataset.name; check(r); });
    refreshPreflight?.();
  };
  // Typed into WhatsApp's search and cleared again: no chat is opened, nothing is sent.
  const check = (r) => {
    if (r.channel !== 'whatsapp') return Promise.resolve();
    r.check = { state: 'checking' }; drawWho();
    const p = call('checkChat', r.chat).then((c) => {
      r.check = c.found === null ? { state: 'unknown', why: `${c.why}.${S.status.phone?.online ? ' The phone will send it.' : ''}` } : { state: c.found ? 'ok' : 'missing', similar: c.similar };
    }).catch((e) => { r.check = { state: 'unknown', why: e.message }; }).finally(() => { if ($('#j-who')) drawWho(); });
    st.checks.push(p);
    return p;
  };
  const addWho = (v) => {
    v = v.trim(); if (!v) return null;
    const ch = $('#j-ch').value;
    if (ch === 'email' && !validEmail(v) && !S.settings.contacts.some((c) => c.address === v)) {
      fieldError($('#j-to'), 'That does not look like an email address — check it before adding.');
      return null;
    }
    const known = S.settings.contacts.find((c) => (c.chat || c.address) === v);
    const r = known ? { ...known } : ch === 'email' ? { channel: 'email', name: v.split('@')[0], address: v } : { channel: 'whatsapp', name: v, chat: v };
    if (st.notify.some((x) => (x.chat || x.address) === (r.chat || r.address))) return null;
    st.notify.push(r);
    $('#j-to').value = '';
    drawWho();
    return check(r);
  };
  call('whatsappChats').then((w) => { st.chats = w.chats || []; st.wa = w.status; if ($('#j-contacts') && $('#j-ch').value === 'whatsapp') $('#j-contacts').innerHTML = options('whatsapp'); }).catch(() => {});
  const draw = async () => {
    body.innerHTML = `
      <h2>New copy${o.requestId ? ' for a request' : ''}</h2>
      <label>Copy these</label>
      <div class="srclist">${st.sources.map((s, i) => `<div><span>${esc(s)}</span><button type="button" class="btn sm ghost" data-rmsrc="${i}">✕</button></div>`).join('') || '<span class="muted">Nothing yet — add files or folders, or drop them here</span>'}</div>
      <div class="row" style="margin-bottom:12px"><button type="button" class="btn sm" id="j-files">+ Files</button><button type="button" class="btn sm" id="j-folders">+ Folders</button></div>
      <label>To this folder
        <div class="row"><input id="j-dest" list="j-recent" style="flex:1" value="${esc(st.dest)}"><button type="button" class="btn" id="j-browse">Browse</button></div>
        <datalist id="j-recent">${S.settings.recentDest.map((d) => `<option value="${esc(d)}">`).join('')}</datalist>
      </label>
      <label>Job name<input id="j-name" value="${esc(o.name || '')}" placeholder="defaults to the first folder name"></label>
      <label>Tell when finished</label>
      <div class="chips" id="j-who" style="margin-bottom:8px"></div>
      <div class="row" style="margin-bottom:10px">
        <select id="j-ch" aria-label="Tell by"><option value="whatsapp" ${st.ch === 'whatsapp' ? 'selected' : ''}>WhatsApp</option><option value="email" ${st.ch === 'email' ? 'selected' : ''}>Email</option></select>
        <input id="j-to" list="j-contacts" placeholder="Start typing a chat or group name, or an email address" style="flex:1" autocomplete="off" value="${esc(st.to)}">
        <datalist id="j-contacts">${options('whatsapp')}</datalist>
        <button type="button" class="btn sm" id="j-addwho">Add</button>
      </div>
      <label>Message (blank = the “Copy finished” template)<textarea id="j-msg" rows="3" placeholder="${esc(S.templates.copyDone)}">${esc(o.message || '')}</textarea></label>
      <label class="switch"><input type="checkbox" id="j-auto" ${st.autoSend ? 'checked' : ''}> Send automatically when the copy finishes</label>
      <div class="card" style="margin:12px 0 0" id="j-preflight" aria-live="polite"></div>
      <div class="dlg-actions"><button class="btn ghost" value="">Cancel</button><button type="button" class="btn primary" id="j-go">Add to queue</button></div>`;
    const keep = () => { st.dest = $('#j-dest').value; o.name = $('#j-name').value; o.message = $('#j-msg').value; st.autoSend = $('#j-auto').checked; st.ch = $('#j-ch').value; st.to = $('#j-to').value; };
    $('#j-files').onclick = async () => { keep(); st.sources.push(...await call('pick', 'files')); draw(); };
    $('#j-folders').onclick = async () => { keep(); st.sources.push(...await call('pick', 'folder')); draw(); };
    $('#j-browse').onclick = async () => { keep(); const [d] = await call('pick', 'dest'); if (d) st.dest = d; draw(); };
    body.querySelectorAll('[data-rmsrc]').forEach((b) => b.onclick = () => { keep(); st.sources.splice(+b.dataset.rmsrc, 1); draw(); });
    drawWho();
    const preflight = () => {
      const names = st.sources.map((x) => x.split(/[\\/]/).filter(Boolean).pop()?.toLowerCase());
      const dupes = [...new Set(names.filter((n, i) => n && names.indexOf(n) !== i))];
      const dest = $('#j-dest')?.value.trim();
      const inside = dest && st.sources.some((x) => dest.toLowerCase().startsWith(x.toLowerCase().replace(/[\\/]+$/, '') + '\\') || dest.toLowerCase() === x.toLowerCase());
      $('#j-preflight').innerHTML = `<b>Before it starts</b><div class="small" style="margin-top:5px">
        ${st.sources.length} item(s) → ${dest ? `<b>${esc(dest)}</b>` : '<span class="bad-t">no destination chosen</span>'}<br>
        Tells: ${st.notify.length ? st.notify.map((r) => `${esc(r.name)} (${r.channel})`).join(', ') : 'no one'}${st.notify.length ? ` · ${$('#j-auto').checked ? 'automatically' : 'only when you press Notify'}` : ''}
        ${dupes.length ? `<br><span class="warn-t">⚠ Same name more than once (${dupes.map(esc).join(', ')}): files may overwrite or skip each other — check the folders.</span>` : ''}
        ${inside ? '<br><span class="bad-t">⚠ The destination is inside a source folder — the copy would chase itself.</span>' : ''}
        </div><div id="j-preflight-backend" class="small" style="margin-top:5px"></div>${st.notify.length ? '<button type="button" class="btn sm ghost" id="j-preview" style="margin-top:7px">Preview the message</button><div class="msg" id="j-preview-text" hidden></div>' : ''}`;
      // Backend preflight (queue.preflightJob): real file count, space,
      // duplicate targets and likely skips, checked before anything is queued.
      const token = ++preflightToken;
      if (st.sources.length && dest) {
        $('#j-preflight-backend').textContent = 'Checking files, space and duplicates…';
        call('preflightJob', { sources: st.sources, dest, notify: st.notify.map(({ check, ...r }) => r), message: $('#j-msg')?.value || '' })
          .then((pf) => {
            if (token !== preflightToken || !$('#j-preflight-backend')) return;
            const skipsVerified = (pf.likelySkips || []).filter((x) => x.verified).length;
            const skipsUnverified = (pf.likelySkips || []).filter((x) => !x.verified).length;
            const issues = (pf.issues || []).filter((i) => i.severity !== 'info');
            $('#j-preflight-backend').innerHTML =
              `${pf.fileCount.toLocaleString()} file(s), ${bytes(pf.totalBytes)}${pf.copyBytes !== pf.totalBytes ? ` · ${bytes(pf.copyBytes)} to copy` : ''}${pf.freeBytes != null ? ` · ${bytes(pf.freeBytes)} free at destination` : ''}` +
              (pf.likelySkipCount ? `<br>${pf.likelySkipCount} already at the destination, likely skipped${skipsVerified ? ` (${skipsVerified} hash-verified` : ''}${skipsUnverified ? `${skipsVerified ? ', ' : ' ('}${skipsUnverified} without verification` : ''}${skipsVerified || skipsUnverified ? ')' : ''}` : '') +
              (issues.length ? `<br>${issues.slice(0, 6).map((i) => `<span class="${i.severity === 'error' ? 'bad-t' : 'warn-t'}">${i.severity === 'error' ? '⛔' : '⚠'} ${esc(i.message)}</span>`).join('<br>')}` : '<br><span class="muted">No problems found.</span>');
          })
          .catch((e) => {
            if (token !== preflightToken || !$('#j-preflight-backend')) return;
            $('#j-preflight-backend').innerHTML = `<span class="warn-t">Preflight could not check: ${esc(String(e.message || e).replace(/^Error invoking remote method 'call': (Error: )?/, ''))}</span>`;
          });
      }
      if ($('#j-preview')) $('#j-preview').onclick = async () => {
        const t = await run(() => call('previewJobMessage', { name: $('#j-name').value, dest: $('#j-dest').value, message: $('#j-msg').value, recipient: st.notify[0] }));
        if (t != null) { $('#j-preview-text').hidden = false; $('#j-preview-text').textContent = t; }
      };
    };
    refreshPreflight = preflight; preflight();
    for (const id of ['#j-dest', '#j-auto']) $(id).addEventListener('input', preflight);
    $('#j-ch').onchange = () => { st.ch = $('#j-ch').value; $('#j-contacts').innerHTML = options(st.ch); $('#j-to').placeholder = st.ch === 'email' ? 'Email address' : 'Start typing a chat or group name'; }; if (st.ch === 'email') $('#j-contacts').innerHTML = options('email');
    // Picked from the suggestions: added (and checked) straight away.
    $('#j-to').oninput = (e) => { if (e.inputType === 'insertReplacementText' || !e.inputType) addWho(e.target.value); };
    $('#j-to').onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); addWho(e.target.value); } };
    $('#j-addwho').onclick = () => addWho($('#j-to').value);
    $('#j-go').onclick = async () => {
      keep();
      // A name typed but not added yet still counts.
      addWho($('#j-to').value);
      $('#j-go').disabled = true; $('#j-go').textContent = 'Checking…';
      await Promise.all(st.checks);
      $('#j-go').disabled = false; $('#j-go').textContent = 'Add to queue';
      const missing = st.notify.filter((r) => r.check?.state === 'missing');
      if (missing.length && !confirm(`WhatsApp has no chat named ${missing.map((r) => `“${r.name}”`).join(', ')}, so the message would not arrive.\n\nPick the right chat from the suggestions, or press OK to queue anyway.`)) return;
      if (!st.notify.length && o.message?.trim() && !confirm('You wrote a message but no one is chosen to get it. Queue the copy without telling anyone?')) return;
      const notify = st.notify.map(({ check, ...r }) => r);
      const id = await run(() => call('addJob', { sources: st.sources, dest: st.dest, name: o.name, notify, requestId: o.requestId, message: o.message, autoSend: st.autoSend }));
      if (id) { dlg.close(); toast('Added to the queue'); go('queue'); }
    };
  };
  await draw();
  dlg.onclose = null;
  if (!dlg.open) dlg.showModal();
}

// ---------------------------------------------------------------- requests
const OPEN = ['new', 'attention'], PROGRESS = ['copying', 'ready'], DONE = ['replied', 'delivered', 'closed'];
const RSTATUS = { new: ['New', 'bad'], maybe: ['Maybe', ''], attention: ['Needs attention', 'bad'], copying: ['Copying', 'info'], ready: ['Copied', 'info'], replied: ['Replied', 'ok'], delivered: ['Delivered', 'ok'], closed: ['Closed', ''], dismissed: ['Dismissed', ''] };

const triage = { q: '', sort: 'oldest', channel: 'all', age: 'all' };
const snoozed = (() => { try { return JSON.parse(localStorage.getItem('snoozed') || '{}'); } catch { return {}; } })();
const saveSnoozed = () => localStorage.setItem('snoozed', JSON.stringify(snoozed));
const isSnoozed = (r) => (snoozed[r.id] || 0) > Date.now();
function nextActionOf(r) {
  if ((S.sends || []).some((x) => x.needsAction && x.context?.requestId === r.id)
    || r.pendingSendIds?.length || r.sendStatus && r.sendStatus !== 'sent'
    || r.pendingSend || r.sendState === 'opened-unconfirmed' || r.sendState === 'tap-to-send-pending') return 'Confirm the message was sent';
  if (r.checklist?.state === 'draft') return 'Check and approve the checklist';
  if (r.checklist?.items?.some((i) => i.status === 'waiting')) return 'Find the waiting items on a drive';
  if (r.status === 'maybe') return 'Decide: is this a request?';
  if (r.matches?.length) return 'Reply with the location or start the copy';
  return 'No catalogue match — search again or ask for the date / drive number';
}
function filteredRequests() {
  const r = S.requests;
  let list = reqFilter === 'open' ? r.filter((x) => OPEN.includes(x.status))
    : reqFilter === 'maybe' ? r.filter((x) => x.status === 'maybe')
    : reqFilter === 'progress' ? r.filter((x) => PROGRESS.includes(x.status))
    : reqFilter === 'done' ? r.filter((x) => DONE.includes(x.status))
    : [...r];
  if (reqFilter === 'open') list = list.filter((x) => !isSnoozed(x));
  const q = triage.q.trim().toLowerCase();
  if (q) list = list.filter((x) => [x.from?.name, x.from?.address, x.from?.chat, x.subject, x.text, x.analysis?.summary].filter(Boolean).join(' ').toLowerCase().includes(q));
  if (triage.channel !== 'all') list = list.filter((x) => x.channel === triage.channel);
  if (triage.age !== 'all') { const ms = { hour: 36e5, day: 864e5, week: 6048e5 }[triage.age]; list = list.filter((x) => Date.now() - x.receivedAt >= ms); }
  const urgency = (x) => (OPEN.includes(x.status) ? 0 : x.status === 'maybe' ? 1 : 2);
  return list.sort((a, b) => triage.sort === 'newest' ? b.receivedAt - a.receivedAt
    : triage.sort === 'urgent' ? urgency(a) - urgency(b) || a.receivedAt - b.receivedAt
    : a.receivedAt - b.receivedAt);
}


function renderTriage() {
  const open = S.requests.filter((x) => OPEN.includes(x.status) && !isSnoozed(x)).sort((a, b) => a.receivedAt - b.receivedAt);
  const snoozedCount = S.requests.filter((x) => OPEN.includes(x.status) && isSnoozed(x)).length;
  const next = open[0];
  $('#r-next').innerHTML = next ? `<div class="next-action"><span>▶ <b>Next action:</b> ${esc(nextActionOf(next))} — <b>${esc(next.from.name)}</b> <span class="muted">(${ago(next.receivedAt)} ago${open.length > 1 ? `, oldest of ${open.length} open` : ''})</span></span><span style="flex:1"></span><button class="btn sm primary" id="r-next-go">Open it</button></div>`
    : snoozedCount ? `<div class="next-action"><span>All open requests are snoozed (${snoozedCount}).</span></div>` : '';
  if ($('#r-next-go')) $('#r-next-go').onclick = () => { selReq = next.id; reqFilter = 'open'; renderRequests(); };
  $('#r-triage').innerHTML = `
    <input type="search" id="r-search" placeholder="Search sender, subject or words…" value="${esc(triage.q)}" aria-label="Search requests">
    <label style="margin:0">Sort <select id="r-sort">
      <option value="oldest" ${triage.sort === 'oldest' ? 'selected' : ''}>Oldest first</option>
      <option value="urgent" ${triage.sort === 'urgent' ? 'selected' : ''}>Most urgent</option>
      <option value="newest" ${triage.sort === 'newest' ? 'selected' : ''}>Newest first</option></select></label>
    <label style="margin:0">Channel <select id="r-channel">
      ${[['all', 'All'], ['whatsapp', 'WhatsApp'], ['email', 'Email'], ['manual', 'Added by hand']].map(([v, t]) => `<option value="${v}" ${triage.channel === v ? 'selected' : ''}>${t}</option>`).join('')}</select></label>
    <label style="margin:0">Waiting <select id="r-age">
      ${[['all', 'Any age'], ['hour', 'Over 1 hour'], ['day', 'Over 1 day'], ['week', 'Over 1 week']].map(([v, t]) => `<option value="${v}" ${triage.age === v ? 'selected' : ''}>${t}</option>`).join('')}</select></label>
    ${snoozedCount ? `<span class="badge warn">${snoozedCount} snoozed</span><button class="btn sm ghost" id="r-unsnooze">Unsnooze all</button>` : ''}`;
  $('#r-search').oninput = (e) => { triage.q = e.target.value; renderRequests(); };
  $('#r-sort').onchange = (e) => { triage.sort = e.target.value; renderRequests(); };
  $('#r-channel').onchange = (e) => { triage.channel = e.target.value; renderRequests(); };
  $('#r-age').onchange = (e) => { triage.age = e.target.value; renderRequests(); };
  if ($('#r-unsnooze')) $('#r-unsnooze').onclick = () => { for (const k of Object.keys(snoozed)) delete snoozed[k]; saveSnoozed(); renderRequests(); };
  renderPendingSends();
  renderIntakeRecovery();
}

// Pending sends: state.sends is the truth ({id, status, pending, needsAction,
// actions, context, to, error}); job.notified[].status/actions fill in only
// for sends the outbox list does not already carry. Actions come from the
// backend, so the buttons offered are exactly the ones that are safe.
function pendingSends() {
  const out = [];
  const seen = new Set();
  for (const x of S.sends || []) {
    if (!x.needsAction && !x.pending && x.status !== 'failed') continue;
    seen.add(x.id);
    const req = x.context?.requestId ? S.requests.find((r) => r.id === x.context.requestId) : null;
    const job = x.context?.jobId ? (S.queue?.jobs || []).find((j) => j.id === x.context.jobId) : null;
    out.push({ ...x, contextLabel: job ? `copy “${job.name}”` : req ? `request from ${req.from.name}` : '' });
  }
  for (const j of S.queue?.jobs || []) for (const n of j.notified || []) {
    const status = n.status || n.state || (n.ok || n.sent ? 'sent' : 'failed');
    if (status === 'sent' || (n.sendId && seen.has(n.sendId))) continue;
    out.push({ id: n.sendId || null, jobId: j.id, to: n.to, status, error: n.error,
      actions: n.actions || [], contextLabel: `copy “${j.name}”` });
  }
  return out;
}
const SEND_ACTIONS = {
  'mark-sent': ['Mark sent', 'markSendSent'],
  'mark-failed': ['Mark not sent', 'markSendFailed'],
  retry: ['Try again', 'retrySend'],
  'retry-force': ['Send another copy', 'retrySendForce'],
  cancel: ['Cancel', 'cancelSend'],
};
function renderPendingSends() {
  const list = pendingSends();
  $('#r-pending').innerHTML = list.length ? `<div class="pending-send" role="alert"><h2>⚠ Messages not confirmed sent (${list.length})</h2>
    ${list.map((x, i) => `<div class="row" style="margin-top:6px"><span><b>${esc(x.to || '')}</b>${x.contextLabel ? ` <span class="muted">(${esc(x.contextLabel)})</span>` : ''} — ${esc(SEND_STATE[x.status] || x.status)}${x.error ? ` <span class="muted">(${esc(x.error)})</span>` : ''}</span><span style="flex:1"></span>
      ${(x.actions?.length ? x.actions : x.id ? ['mark-sent', 'retry-force'] : []).filter((a) => SEND_ACTIONS[a]).map((a) =>
        `<button class="btn sm ${a === 'mark-sent' ? 'primary' : ''}" data-send-act="${a}" data-i="${i}">${SEND_ACTIONS[a][0]}</button>`).join('')}
      ${!x.id && x.jobId ? `<button class="btn sm primary" data-send-act="notify-job" data-i="${i}">Notify again</button>` : ''}</div>`).join('')}</div>` : '';
  $$('#r-pending [data-send-act]').forEach((b) => b.onclick = async () => {
    const x = list[+b.dataset.i];
    const act = b.dataset.sendAct;
    if (act === 'notify-job') {
      const r = await run(() => call('notifyJob', x.jobId));
      if (r) toastSendResults(r);
    } else if (act === 'retry-force' || SEND_ACTIONS[act]?.[1] === 'retrySendForce') {
      if (!confirm(`This message may already have been sent to ${x.to}. Send another copy anyway?`)) return;
      const r = await run(() => call('retrySend', x.id, { force: true }));
      if (r) toastSendResults(r);
    } else if (act === 'retry') {
      const r = await run(() => call('retrySend', x.id));
      if (r) toastSendResults(r);
    } else {
      const method = SEND_ACTIONS[act][1];
      const r = await run(() => call(method, x.id));
      if (r) toast(act === 'mark-sent' ? `Marked as sent to ${x.to}` : act === 'mark-failed' ? `Marked as not sent to ${x.to} — Try again is now safe` : `Cancelled the message to ${x.to}`);
    }
    refresh();
  });
}

// Intake recovery: messages intake suppressed, grouped or discarded, held by
// the backend (state.intakeRecovery) with restore/split/merge/dismiss.
const INTAKE_REASONS = {
  'duplicate-suppressed': 'duplicate', 'grouped-follow-up': 'grouped follow-up',
  'low-score': 'read as small talk', 'ignored-sender': 'ignored sender',
  'verified-business': 'verified business', 'already-seen': 'already seen',
  'analysis-failed': 'could not be read',
};
function renderIntakeRecovery() {
  const items = S.intakeRecovery || S.discardedIntake || [];
  $('#r-intake').innerHTML = items.length ? `<div class="intake-box"><h2>Held messages (${items.length})</h2>
    <p class="small muted">Messages that were discarded, suppressed as duplicates, or grouped into another request. Nothing here was added as a request — restore it if it should have been.</p>
    ${items.map((x, i) => {
      const actions = x.actions?.length ? x.actions
        : x.reason === 'grouped-follow-up' || x.groupedInto ? ['split', 'dismiss'] : ['restore', 'dismiss'];
      const related = x.relatedRequestId || x.groupedInto;
      return `<div class="row" style="margin-top:6px;align-items:flex-start"><span class="badge warn">${esc(INTAKE_REASONS[x.reason] || x.reason || x.state || 'held')}</span>
      <span style="flex:1;min-width:220px"><b>${esc(x.from?.name || x.from || '')}</b> ${esc(String(x.text || x.summary || '').slice(0, 160))}
      <span class="small muted">${x.detail ? `· ${esc(x.detail)}` : ''}${x.score != null ? ` · score ${x.score}` : ''}${x.imageCount ? ` · ${x.imageCount} picture(s) not kept` : ''}${x.fileNames?.length ? ` · ${esc(x.fileNames.join(', '))} not kept` : ''}${x.seenCount > 1 ? ` · seen ${x.seenCount} times` : ''}</span></span>
      ${actions.includes('restore') ? `<button class="btn sm" data-intake="restore" data-i="${i}">Restore as request</button>` : ''}
      ${actions.includes('split') ? `<button class="btn sm" data-intake="split" data-i="${i}">Split out</button>` : ''}
      ${actions.includes('merge') && related ? `<button class="btn sm ghost" data-intake="merge" data-i="${i}">Merge into request</button>` : ''}
      ${actions.includes('dismiss') ? `<button class="btn sm ghost" data-intake="dismiss" data-i="${i}">Dismiss</button>` : ''}</div>`;
    }).join('')}</div>` : '';
  $$('#r-intake [data-intake]').forEach((b) => b.onclick = async () => {
    const x = items[+b.dataset.i];
    const act = b.dataset.intake;
    const method = { restore: 'restoreIntake', split: 'splitIntake', merge: 'mergeIntake', dismiss: 'dismissIntake' }[act];
    const r = await run(() => call(method, x.id, act === 'merge' ? (x.relatedRequestId || x.groupedInto) : undefined));
    if (r === undefined) return;
    toast(act === 'dismiss' ? 'Held message dismissed'
      : act === 'merge' ? 'Merged into the request'
      : act === 'split' ? 'Split out as its own request' : 'Restored as a request');
    if (r?.id && act !== 'dismiss') { selReq = r.id; reqFilter = 'all'; }
    refresh();
  });
}

function renderRequests() { return withPreserved(renderRequestsInner); }
function renderRequestsInner() {
  const counts = { open: S.requests.filter((x) => OPEN.includes(x.status)).length, maybe: S.requests.filter((x) => x.status === 'maybe').length, progress: S.requests.filter((x) => PROGRESS.includes(x.status)).length };
  $('#nav-requests').textContent = counts.open || '';
  $$('#r-tabs button').forEach((b) => { b.classList.toggle('active', b.dataset.f === reqFilter); const n = counts[b.dataset.f]; b.textContent = b.textContent.replace(/ \(\d+\)$/, '') + (n ? ` (${n})` : ''); });
  renderTriage();
  const list = filteredRequests();
  // Ticked requests (several false alarms at once): only those still listed stay ticked.
  for (const id of [...ticked]) if (!list.some((r) => r.id === id)) ticked.delete(id);
  const untickedShown = list.filter((r) => !ticked.has(r.id) && r.status !== 'dismissed').length;
  $('#r-bulk').style.display = ticked.size ? '' : 'none';
  $('#r-bulk').innerHTML = ticked.size ? `<b>${ticked.size} ticked</b>
    <button class="btn" id="r-dismiss">Not a request</button>
    <button class="btn" id="r-ignore" title="Also ignore everything these senders send from now on">Not a request · ignore sender${ticked.size > 1 ? 's' : ''}</button>
    ${untickedShown ? `<button class="btn ghost" id="r-tickall">Tick all shown (${list.filter((r) => r.status !== 'dismissed').length})</button>` : ''}
    <button class="btn ghost" id="r-untick">Clear</button>` : '';
  $('#r-list').innerHTML = list.map((r) => {
    const [label, cls] = RSTATUS[r.status] || [r.status, ''];
    const old = OPEN.includes(r.status) && Date.now() - r.receivedAt > S.settings.reminders.afterMin * 60000;
    return `<div class="req ${r.id === selReq ? 'sel' : ''} ${old ? 'old' : ''} ${ticked.has(r.id) ? 'ticked' : ''}" data-id="${r.id}" tabindex="0" role="button" aria-pressed="${r.id === selReq}" aria-label="Request from ${esc(r.from.name)}, ${label}, ${ago(r.receivedAt)} ago. Next: ${esc(nextActionOf(r))}">
      <div class="who">${r.status === 'dismissed' ? '' : `<input type="checkbox" class="tick" title="Tick to mark several as not a request" ${ticked.has(r.id) ? 'checked' : ''}>`}<span class="ch ${r.channel}">${r.channel === 'whatsapp' ? 'WA' : r.channel === 'email' ? 'MAIL' : 'ADDED'}</span>${esc(r.from.name)}<span class="t ${old ? 'age' : ''}" title="${new Date(r.receivedAt).toLocaleString()}">${ago(r.receivedAt)}${old ? ' · waiting' : ''}</span></div>
      <div class="sum">${esc(r.analysis?.summary || r.text)}</div>
      <div class="row" style="margin-top:6px"><span class="badge ${cls}">${label}</span>${r.matches?.length ? `<span class="badge info">${r.matches.length} match${r.matches.length > 1 ? 'es' : ''}</span>` : '<span class="badge">no match</span>'}${r.images?.length || r.hasMedia ? '<span class="badge">picture</span>' : ''}${r.files?.length ? '<span class="badge">spreadsheet</span>' : ''}${isSnoozed(r) ? `<span class="badge warn">snoozed until ${new Date(snoozed[r.id]).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}</span>` : ''}</div>
      ${OPEN.includes(r.status) || r.status === 'maybe' ? `<div class="small" style="margin-top:5px">Next: <b>${esc(nextActionOf(r))}</b></div>` : ''}
    </div>`;
  }).join('') || '<div class="empty">Nothing here</div>';
  renderRequestDetail();
}

$('#r-tabs').onclick = (e) => { if (e.target.dataset.f) { reqFilter = e.target.dataset.f; renderRequests(); } };
$('#r-list').onkeydown = (e) => {
  if (!['Enter', ' '].includes(e.key) || e.target.classList.contains('tick')) return;
  const id = e.target.closest('.req')?.dataset.id;
  if (id) { e.preventDefault(); selReq = id; renderRequests(); document.querySelector(`.req[data-id="${id}"]`)?.focus(); }
};
$('#r-list').onclick = (e) => {
  const id = e.target.closest('.req')?.dataset.id;
  if (!id) return;
  if (e.target.classList.contains('tick')) { e.target.checked ? ticked.add(id) : ticked.delete(id); renderRequests(); return; }
  selReq = id; renderRequests();
};
$('#r-bulk').onclick = (e) => {
  if (e.target.id === 'r-untick') { ticked.clear(); renderRequests(); }
  if (e.target.id === 'r-tickall') { for (const r of filteredRequests()) if (r.status !== 'dismissed') ticked.add(r.id); renderRequests(); }
  if (e.target.id === 'r-ignore') run(async () => {
    const ids = [...ticked];
    const names = [...new Set(S.requests.filter((r) => ticked.has(r.id)).map((r) => r.channel === 'email' ? r.from.address || r.from.name : r.from.chat || r.from.name))];
    if (!confirm(`Never treat messages from these as requests?\n\n${names.join('\n')}\n\nUndo in Settings → Never a request.`)) return;
    await call('ignoreSenders', ids);
    await call('dismissRequests', ids);
    ticked.clear();
    await refresh();
    toast(`Ignoring ${names.length} sender${names.length > 1 ? 's' : ''}`);
  });
  if (e.target.id === 'r-dismiss') run(async () => {
    const n = await call('dismissRequests', [...ticked]);
    ticked.clear();
    await refresh();
    toast(`${n} marked as not a request (still under All)`);
  });
};
window.api.on('open-request', (id) => { selReq = id; reqFilter = 'all'; go('requests'); });
window.api.on('go', (p) => go(p));

function matchTable(rows, selectable, opts = {}) {
  if (!rows.length) return '<div class="empty">No catalogue rows match. Try Find Data with other words, or ask for the date / drive number.</div>';
  // Raw recordings and episodes side by side: the first column says which, and of which series.
  rows = rows.map((r) => ({ ...r, what: r.kind === 'episode' ? `Episode · ${r.series} ${r.episodeNo}` : r.seriesLabel, from: r.kind === 'episode' ? r.rawId : '' }));
  const NAMES = { what: 'Series', id: 'Id', from: 'From raw', folder: 'Folder', date: 'Date', place: 'Place', event: 'Event', title: 'Topic', path: 'Path' };
  const has = Object.keys(NAMES).filter((c) => rows.some((r) => r[c]));
  // Every backup column is shown, even when empty: "—" there means not backed up on it yet.
  const locs = [...new Set(rows.flatMap((r) => [...(r.backups || []), ...(r.locations || []).map((l) => l.label)]))];
  const showCells = has.length + locs.length < 3;
  const head = showCells ? rows[0].headers : [...has.map((c) => NAMES[c]), ...locs.map((l) => l.replace(/\s*backup$/i, ''))];
  const cells = (r) => showCells ? r.cells : [...has.map((c) => r[c]), ...locs.map((l) => (r.locations || []).find((x) => x.label === l)?.value || '—')];
  const disk = (r) => {
    const f = r.found || [];
    if (!f.length) return '<span class="muted">Not on a connected drive</span>';
    const best = f[0];
    const sub = [best.exact ? '' : 'date differs — check', best.isFile ? 'single file' : 'folder',
      f.length > 1 ? `also on ${f.length - 1} other drive${f.length > 2 ? 's' : ''}` : ''].filter(Boolean).join(' · ');
    return driveLabelHtml({ where: best.label || best.volumeLabel || '', path: best.path, tape: best.tape, offline: best.offline, sub }, true)
      + `<div class="prov" title="${esc(f.map((x) => x.path).join('\n'))}">${esc(best.path)}</div>`;
  };
  const anyDisk = rows.some((r) => r.found);
  const cellHtml = (r, c, k) => {
    const isLoc = !showCells && k >= has.length;
    if (isLoc) return c === '—' ? '<td class="loc-empty" title="Not backed up here yet">—</td>' : `<td class="loc-val" title="${esc(head[k])}: ${esc(c)}">${esc(c)}</td>`;
    return `<td${!showCells && ['id', 'from', 'folder', 'date'].includes(has[k]) ? ' class="nw"' : ''}>${esc(c)}</td>`;
  };
  const actions = (r, i) => opts.actions ? `<td class="nw"><div class="row" style="gap:4px">
      <button class="btn sm primary" data-find-act="copy" data-i="${i}">Copy…</button>
      ${selReq ? `<button class="btn sm" data-find-act="add" data-i="${i}" title="Add to the selected request's checklist">+ Checklist</button>` : ''}
      <button class="btn sm ghost" data-find-act="loc" data-i="${i}" title="Copy the location as text">Copy location</button></div></td>` : '';
  return `<div class="reswrap"${opts.tall ? ' style="max-height:none"' : ''}><table class="res"><thead><tr>${selectable ? '<th><span class="sr-only">Select</span></th>' : ''}${anyDisk ? '<th>Drive / tape</th>' : ''}${head.map((h) => `<th>${esc(h)}</th>`).join('')}<th>Match</th>${opts.actions ? '<th>Actions</th>' : ''}</tr></thead><tbody>
    ${rows.map((r, i) => { const [cls, label] = confidenceOf(r); return `<tr>${selectable ? `<td><input type="checkbox" data-row="${i}" aria-label="Select match ${i + 1}: ${esc(r.title || r.id || '')}" ${i === 0 ? 'checked' : ''}></td>` : ''}${anyDisk ? `<td class="drive-cell">${disk(r)}</td>` : ''}${cells(r).map((c, k) => cellHtml(r, c, k)).join('')}<td><span class="conf ${cls}">${label}</span><div class="why">${esc(whyText(r))}</div><div class="prov" title="Catalogue provenance">${esc([r.file, r.sheet, r.row ? `row ${r.row}` : ''].filter(Boolean).join(' · '))}</div></td>${actions(r, i)}</tr>`; }).join('')}
  </tbody></table></div>`;
}

function renderRequestDetail() {
  const r = S.requests.find((x) => x.id === selReq);
  const d = $('#r-detail');
  if (!r) { d.innerHTML = '<div class="empty">Select a request</div>'; return; }
  const a = r.analysis || {};
  const [label, cls] = RSTATUS[r.status] || [r.status, ''];
  // Checklist and matches side by side as tabs: the checklist first once there is one.
  const tab = reqTabs[r.id] || (r.checklist?.items.length ? 'checklist' : 'matches');
  const cl = r.checklist;
  const clCount = cl ? (cl.state === 'draft' ? `draft · ${cl.items.length}` : `${cl.items.filter((i) => i.status === 'done').length} of ${cl.items.length} done`) : '';
  d.innerHTML = `
    <div class="title-row"><h2 style="margin:0">${esc(r.from.name)} <span class="ch ${r.channel}">${r.channel}</span></h2><span class="badge ${cls}">${label}</span></div>
    <div class="small" style="margin:4px 0">Next: <b>${esc(nextActionOf(r))}</b></div>
    <div class="small">${new Date(r.receivedAt).toLocaleString()}${r.from.address ? ' · ' + esc(r.from.address) : ''}${r.from.chat && r.from.chat !== r.from.name ? ' · chat ' + esc(r.from.chat) : ''}</div>
    <div class="msg">${esc(r.text)}</div>
    ${r.images?.length ? `<div class="thumbs">${r.images.map((p) => `<img src="${fileUrl(p)}" data-open="${esc(p)}">`).join('')}</div>` : ''}
    ${Object.values(r.ocr || {}).some(Boolean) ? `<details class="small" style="margin:4px 0 8px"><summary>Words read from the picture</summary><div class="msg">${esc(Object.values(r.ocr).filter(Boolean).join('\n'))}</div></details>` : ''}
    <div class="chips" style="margin-bottom:8px">${(r.files || []).map((f) => { const s = r.sheets?.[f]; return `<button type="button" class="chip sheet" data-open="${esc(f)}" title="Open the spreadsheet">📊 ${esc(baseName(f))}${s ? ` · ${s.error ? 'could not be read' : `${s.rows} row${s.rows === 1 ? '' : 's'}`}` : ''}</button>`; }).join('')}<button class="btn sm ghost" id="rd-sheet" title="Or drop a spreadsheet on this request">+ Spreadsheet</button></div>
    ${Object.values(r.sheets || {}).some((s) => s.text) ? `<details class="small" style="margin:4px 0 8px"><summary>Rows read from the spreadsheet</summary><div class="msg">${esc(Object.values(r.sheets).map((s) => s.text).filter(Boolean).join('\n\n'))}</div></details>` : ''}
    ${r.hasMedia && !r.images?.length ? '<p class="small">This message had a picture. Open the chat in the WhatsApp window and use <b>From open WhatsApp chat</b> to bring it in.</p>' : ''}
    <div class="chips" style="margin-bottom:8px">
      <span class="chip">${a.source === 'claude' ? 'Read by Claude' : 'Read by patterns'}</span>
      ${(a.ids || []).filter((x) => !x.includes(':')).map((x) => `<span class="chip">${esc(x)}</span>`).join('')}
      ${(a.dates || []).map((x) => `<span class="chip">${esc(x)}</span>`).join('')}
      ${(a.keywords || []).map((x) => `<span class="chip">${esc(x)}</span>`).join('')}
    </div>
    ${a.summary && a.source === 'claude' ? `<p><b>${esc(a.summary)}</b></p>` : ''}
    <div class="tabs rd-tabs">
      <button data-tab="checklist" class="${tab === 'checklist' ? 'active' : ''}">Checklist${clCount ? ` (${clCount})` : ''}</button>
      <button data-tab="matches" class="${tab === 'matches' ? 'active' : ''}">Matches (${(r.matches || []).length})</button>
    </div>
    <div class="rd-panel" data-panel="checklist" ${tab === 'checklist' ? '' : 'hidden'}>${checklistHtml(r)}</div>
    <div class="rd-panel" data-panel="matches" ${tab === 'matches' ? '' : 'hidden'}>
      <div class="row"><input id="rd-q" placeholder="Search the catalogue for this request" style="flex:1" value="${esc(a.searchText || '')}"><button class="btn sm" id="rd-search">Search</button><button class="btn sm ghost" id="rd-re">Read again</button></div>
      <div id="rd-matches">${matchTable(r.matches || [], true)}</div>
      <div class="row">
        <button class="btn primary" id="rd-locate">Reply with location</button>
        <button class="btn" id="rd-copy">Copy selected…</button>
      </div>
    </div>
    <div class="row">
      <button class="btn" id="rd-notfound">Reply: not found</button>
      <button class="btn" id="rd-reply">Write reply…</button>
      <span style="flex:1"></span>
      ${r.status === 'maybe' ? '<button class="btn" id="rd-isreq">It is a request</button>' : ''}
      <button class="btn ghost" id="rd-close">${OPEN.includes(r.status) || r.status === 'maybe' ? 'Mark done' : 'Reopen'}</button>
      ${isSnoozed(r) ? '<button class="btn ghost" id="rd-unsnooze">Unsnooze</button>' : OPEN.includes(r.status) ? '<button class="btn ghost" id="rd-snooze" title="Hide from Open until later (this computer only)">Snooze 1h</button>' : ''}
      <button class="btn ghost danger" id="rd-del">Delete</button>
    </div>
    <div class="history">${r.history.map((h) => `<div>${new Date(h.at).toLocaleString()} — ${esc(h.text)}</div>`).join('')}</div>`;

  d.querySelectorAll('[data-tab]').forEach((b) => b.onclick = () => {
    reqTabs[r.id] = b.dataset.tab;
    d.querySelectorAll('[data-tab]').forEach((x) => x.classList.toggle('active', x === b));
    d.querySelectorAll('[data-panel]').forEach((p) => { p.hidden = p.dataset.panel !== b.dataset.tab; });
  });
  const selected = () => $$('#rd-matches input[data-row]:checked').map((c) => r.matches[+c.dataset.row]);
  wireChecklist(r, selected);
  d.querySelectorAll('[data-open]').forEach((img) => img.onclick = () => call('openPath', img.dataset.open));
  $('#rd-sheet').onclick = async () => { const p = await call('pick', 'sheet'); if (p.length) run(() => call('attachToRequest', r.id, p), 'Spreadsheet read into this request'); };
  $('#rd-search').onclick = async () => { r.matches = await call('search', $('#rd-q').value); $('#rd-matches').innerHTML = matchTable(r.matches, true); call('setRequest', r.id, { matches: r.matches }); };
  $('#rd-q').onkeydown = (e) => e.key === 'Enter' && $('#rd-search').click();
  $('#rd-re').onclick = () => run(() => call('reanalyse', r.id), 'Read again');
  if ($('#rd-isreq')) $('#rd-isreq').onclick = () => call('setRequest', r.id, { status: 'new' });
  $('#rd-close').onclick = () => call('setRequest', r.id, { status: OPEN.includes(r.status) || r.status === 'maybe' ? 'closed' : 'new' });
  if ($('#rd-snooze')) $('#rd-snooze').onclick = () => { snoozed[r.id] = Date.now() + 36e5; saveSnoozed(); toast('Snoozed for 1 hour'); renderRequests(); };
  if ($('#rd-unsnooze')) $('#rd-unsnooze').onclick = () => { delete snoozed[r.id]; saveSnoozed(); renderRequests(); };
  $('#rd-del').onclick = () => confirm('Delete this request?') && call('deleteRequest', r.id);
  $('#rd-locate').onclick = async () => {
    const rows = selected();
    if (!rows.length) return toast('Tick the matching rows first', true);
    replyDialog(r, await call('locatedMessage', r.id, rows));
  };
  $('#rd-notfound').onclick = async () => replyDialog(r, await call('notFoundMessage', r.id));
  $('#rd-reply').onclick = () => replyDialog(r, '');
  $('#rd-copy').onclick = async () => {
    const rows = selected();
    const sources = [], missing = [], unsure = [], offline = new Set();
    for (const row of rows) {
      const f = (row.found || [])[0];
      if (f?.offline) { offline.add(f.tape); continue; }
      if (f) { sources.push(f.session || f.path); if (!f.exact) unsure.push(row.folder); }
      else if (row.path && await call('exists', row.path)) sources.push(row.path);
      else missing.push(row.folder || row.id);
    }
    const recipient = await call('recipientFor', r.id);
    if (offline.size) toast(`Load tape ${[...offline].join(', ')} first. When the drive light is steady, press Tape ready on Find Data, then Copy selected again.`, true);
    if (missing.length) toast(`Not on a connected drive: folder ${missing.join(', ')}. Plug in the drive (it is found automatically) or add the folder by hand.`, true);
    if (unsure.length) toast(`Folder ${unsure.join(', ')}: number found but the date on disk differs. Check before copying.`, true);
    newJob({ sources, requestId: r.id, notify: recipient ? [recipient] : [], name: rows[0] ? (rows[0].kind === 'episode' ? `${rows[0].series} ${rows[0].episodeNo}` : [rows[0].id, rows[0].title].filter(Boolean).join(' ')) : '' });
  };
}

// ---------------------------------------------------------------- checklist
// What the request asks for, item by item, with the drive each is on (electron/main.js draftChecklist).
// A draft until you approve it; then one copy per item, ticked off as each finishes.
const ISTATUS = { copying: ['⏳', 'Copying'], waiting: ['⚠', 'Waiting'], failed: ['✗', 'Failed'], todo: ['☐', 'To do'], done: ['✓', 'Done'], unavailable: ['—', 'Not available'] };
let clText = ''; // the "add your own" box, kept across redraws

function checklistHtml(r) {
  const c = r.checklist;
  const add = `<div class="row cl-add"><input id="cl-text" placeholder="Add your own: a to-do, or a name for folders you pick" style="flex:1" value="${esc(clText)}">
      <button class="btn sm" id="cl-todo">+ To-do</button><button class="btn sm" id="cl-folders">+ Folders</button><button class="btn sm" id="cl-files">+ Files</button><button class="btn sm" id="cl-rows" title="The rows ticked in the matches above">+ Ticked rows</button></div>`;
  if (!c) return `<div class="cl"><div class="cl-head"><b>Checklist</b><span class="muted small">none yet</span><button class="btn sm" id="cl-make">Make from the message</button></div>${add}</div>`;
  const draft = c.state === 'draft';
  const n = c.items.filter((i) => i.status === 'done').length;
  const where = (i) => i.kind === 'todo' ? '' : i.sources?.length
    ? `<div class="from-line"><span class="from-word">Copy from</span>${driveLabelHtml({ where: i.where, path: i.sources[0] })}</div><div class="prov" title="${esc(i.sources.join('\n'))}">${esc(i.sources[0])}</div>`
    : ['draft', 'waiting'].includes(i.status) ? `<div class="from-line"><span class="from-word">Copy from</span><span class="cl-bad"><b>Nothing yet</b> — find it on a drive or link a folder</span></div>${i.where ? driveLabelHtml({ where: i.where, offline: /^Tape /.test(i.where), sub: 'catalogue says it is here' }) : ''}` : '';
  const acts = (i) => draft ? '<button class="btn sm ghost" data-a="remove" aria-label="Remove job from queue" title="Take off the list">✕</button>'
    : i.status === 'copying' ? '<span class="small muted">in the queue</span>'
    : ['done', 'unavailable'].includes(i.status) ? '<button class="btn sm ghost" data-a="reopen">Undo</button>'
    : `${i.kind === 'todo' ? '<button class="btn sm" data-a="done">Done</button>' : '<button class="btn sm" data-a="copy">Copy again</button>'}<button class="btn sm ghost" data-a="unavailable">Can’t do…</button>`;
  const open = (i) => i.kind === 'copy' && !['done', 'copying', 'unavailable'].includes(i.status);
  // Every place the drive search found it by name: the same recording can be on several drives.
  const hits = (i) => !open(i) || !i.hits?.length ? '' : `<div class="cl-hits"><div class="small muted">Found on these drives (${i.hits.length}) — pick the one to copy from:</div>${i.hits.map((h, k) => `<div class="cl-hit">
      <span>${driveLabelHtml({ where: h.label || h.where, path: h.path, sub: h.isFile ? `single file · ${bytes(h.size)}` : 'folder' })}${h.exact ? '' : '<div class="warn-t small">⚠ Date not in the name — check this is the right one</div>'}<div class="hit-path" title="${esc(h.path)}">${esc(h.path)}</div></span>
      <button class="btn sm primary" data-hit="${k}">Use this drive</button></div>`).join('')}</div>`;
  const find = (i) => !open(i) ? '' : `<div class="row cl-find">
      <button class="btn sm ghost" data-a="find" ${c.searching ? 'disabled' : ''} title="Plugged-in hard drives only, not NAS shares">${i.searchedAt ? 'Search hard drives again' : 'Find on hard drives'}</button>
      ${nasDrives().length ? `<button class="btn sm ghost" data-a="nas" ${c.searching ? 'disabled' : ''} title="Choose a NAS share, or all connected drives">Search a NAS…</button>` : ''}
      <button class="btn sm ghost" data-a="link" title="Pick the file or folder yourself, from any drive or share">Link file…</button></div>`;
  const rows = c.items.map((i) => `<div class="cl-item ${draft ? '' : i.status}" data-item="${esc(i.id)}">
      <span class="cl-ic" role="img" aria-label="${esc(draft ? 'Draft item' : ISTATUS[i.status]?.[1] || i.status)}" title="${esc(ISTATUS[i.status]?.[1] || '')}">${draft ? (i.kind === 'todo' ? '☐' : '⧉') : ISTATUS[i.status]?.[0] || ''}</span>
      <div class="cl-main">
        <div class="cl-title">${esc(i.title)}${i.kind === 'todo' ? ' <span class="badge">to-do</span>' : ''}</div>
        ${i.ask && i.ask !== i.title ? `<div class="small muted">Asked: ${esc(i.ask)}</div>` : ''}
        ${draft && i.candidates?.length > 1 ? `<select class="cl-pick" title="Other catalogue rows for this item">${i.candidates.map((m, k) => `<option value="${k}" ${m.title === i.title ? 'selected' : ''}>${esc(m.title)}</option>`).join('')}</select>` : ''}
        ${where(i)}${backupChipsHtml(i.backups)}${i.note ? `<div class="small" style="margin-top:5px">${esc(i.note)}</div>` : ''}
        ${hits(i)}${find(i)}
      </div>
      <div class="cl-act">${acts(i)}</div>
    </div>`).join('') || '<div class="small muted">Empty: add items below.</div>';
  const who = c.notify?.length ? c.notify.map((x) => `${esc(x.name)} (${x.channel === 'email' ? 'email' : 'WhatsApp'})`).join(', ') : 'no one (added by hand)';
  const foot = draft
    ? `<label>Copy everything to<div class="row"><input id="cl-dest" list="cl-recent" style="flex:1" value="${esc(c.dest)}"><button class="btn sm" id="cl-browse">Browse</button></div>
        <datalist id="cl-recent">${S.settings.recentDest.map((d) => `<option value="${esc(d)}">`).join('')}</datalist></label>
       <label class="switch"><input type="checkbox" id="cl-auto" ${c.autoSend ? 'checked' : ''}> When every item is done, tell ${who} automatically</label>
       <div class="row"><button class="btn primary" id="cl-approve">Approve · start ${c.items.filter((i) => i.kind === 'copy').length} cop${c.items.filter((i) => i.kind === 'copy').length === 1 ? 'y' : 'ies'}</button><button class="btn ghost" id="cl-make">Make again from the message</button></div>`
    : `<div class="row"><b>${n} of ${c.items.length} done</b><span class="small muted">→ ${esc(c.dest || '')}</span><span style="flex:1"></span>
       ${c.sentAt ? `<span class="small muted">Told ${ago(c.sentAt)} ago</span>` : c.autoSend ? '<span class="small muted">Message goes when all are done</span>' : ''}
       <button class="btn ${n === c.items.length && !c.sentAt ? 'primary' : ''}" id="cl-complete">${n === c.items.length ? 'Send the message…' : 'Complete and send…'}</button></div>`;
  const waiting = c.items.filter((i) => open(i) && !i.sources?.length).length;
  return `<div class="cl"><div class="cl-head"><b>Checklist</b><span class="badge ${draft ? 'warn' : n === c.items.length ? 'ok' : 'info'}">${draft ? 'Draft: check, then approve' : 'Approved'}</span>
      ${c.searching ? '<span class="badge info">Searching the drives…</span>' : waiting ? `<span style="flex:1"></span><button class="btn sm" id="cl-findall" title="Looks for every item still waiting, by its name, on the plugged-in hard drives (not NAS shares)">Find all ${waiting} on hard drives</button>${nasDrives().length ? '<button class="btn sm ghost" id="cl-findnas">Search a NAS…</button>' : ''}` : ''}</div>
    ${rows}${add}${foot}</div>`;
}

// NAS shares connected now: searched only when you choose one.
const nasDrives = () => (S.status.drives?.drives || []).filter((d) => d.network && !d.tape);
async function pickNas() {
  const nas = nasDrives();
  const name = (d) => d.label || d.root;
  const pick = await choose('Search where?', [...nas.map(name), 'All connected drives']);
  return !pick ? null : pick === 'All connected drives' ? 'all' : nas.find((d) => name(d) === pick)?.root || null;
}

function wireChecklist(r, selected) {
  const c = r.checklist;
  const save = (cl) => run(() => call('saveChecklist', r.id, cl));
  const each = (sel, fn) => $$(sel).forEach(fn);
  if ($('#cl-text')) $('#cl-text').oninput = (e) => { clText = e.target.value; };
  if ($('#cl-make')) $('#cl-make').onclick = () => (!c || c.state !== 'draft' || !c.edited || confirm('Make the list again from the message? Your changes to it are lost.')) && run(() => call('draftChecklist', r.id));
  const addItem = async (o) => { if (await run(() => call('addChecklistItem', r.id, o))) clText = ''; };
  $('#cl-todo').onclick = () => clText.trim() ? addItem({ title: clText }) : toast('Write the to-do first', true);
  $('#cl-folders').onclick = async () => { const p = await call('pick', 'folder'); if (p.length) addItem({ title: clText, sources: p }); };
  $('#cl-files').onclick = async () => { const p = await call('pick', 'files'); if (p.length) addItem({ title: clText, sources: p }); };
  $('#cl-rows').onclick = async () => {
    const rows = selected();
    if (!rows.length) return toast('Tick rows in the matches above first', true);
    for (const row of rows) await addItem({ row });
  };
  if (!c) return;
  each('#r-detail .cl-item', (el) => {
    const item = c.items.find((i) => i.id === el.dataset.item);
    const pick = el.querySelector('.cl-pick');
    if (pick) pick.onchange = async () => {
      const next = await run(() => call('itemFromRow', item.candidates[+pick.value], item.ask));
      if (next) save({ ...c, items: c.items.map((i) => (i === item ? { ...next, id: item.id, candidates: item.candidates } : i)) });
    };
    el.querySelectorAll('[data-hit]').forEach((b) => b.onclick = () => run(() => call('checklistItem', r.id, item.id, 'link', [item.hits[+b.dataset.hit].path]), c.state === 'approved' ? 'Linked: copying it now' : 'Linked'));
    el.querySelectorAll('[data-a]').forEach((b) => b.onclick = async () => {
      const a = b.dataset.a;
      if (a === 'find' || a === 'nas') {
        const where = a === 'nas' ? await pickNas() : 'disks';
        if (!where) return;
        b.disabled = true; b.textContent = 'Searching…';
        const n = await run(() => call('findOnDrives', r.id, item.id, where));
        if (n === 0) toast(`Not found by name${where === 'disks' ? ' on the hard drives. Try Search a NAS…, or' : '. Use'} Link file… to pick it yourself.`, true);
        return;
      }
      if (a === 'link') {
        const kind = await choose(`Link to “${item.title.slice(0, 60)}”`, ['A file', 'A folder']);
        if (!kind) return;
        const p = await call('pick', kind === 'A file' ? 'files' : 'folder');
        if (p.length) run(() => call('checklistItem', r.id, item.id, 'link', p), c.state === 'approved' ? 'Linked: copying it now' : 'Linked');
        return;
      }
      let note = '';
      if (a === 'unavailable') { note = await askText(`Why can’t “${item.title}” be done?`, 'This goes in the message, e.g. “drive 112 is damaged”, “not recorded that day”'); if (note == null) return; }
      run(() => call('checklistItem', r.id, item.id, a, note));
    });
  });
  const findAll = async (where) => {
    if (!where) return;
    const n = await run(() => call('findOnDrives', r.id, null, where));
    if (n != null) toast(n ? `Found ${n} item${n > 1 ? 's' : ''}: pick where to copy from` : `Nothing more found${where === 'disks' ? ' on the hard drives. Try Search a NAS…, or use' : '. Use'} Link file… on an item.`, !n);
  };
  if ($('#cl-findall')) $('#cl-findall').onclick = () => findAll('disks');
  if ($('#cl-findnas')) $('#cl-findnas').onclick = async () => findAll(await pickNas());
  if (c.state === 'draft') {
    $('#cl-dest').onchange = (e) => save({ ...c, dest: e.target.value.trim() });
    $('#cl-browse').onclick = async () => { const [d] = await call('pick', 'dest'); if (d) save({ ...c, dest: d }); };
    $('#cl-auto').onchange = (e) => save({ ...c, autoSend: e.target.checked });
    $('#cl-approve').onclick = () => run(() => call('approveChecklist', r.id, { ...c, dest: $('#cl-dest').value.trim() }), 'Approved: copies are in the queue');
  } else {
    $('#cl-complete').onclick = async () => {
      const text = await askText(`Message to ${r.from.name}`, '', await call('checklistMessage', r.id), 'Send');
      if (text == null) return;
      const out = await run(() => call('completeRequest', r.id, text));
      if (out) { toastSendResults(out.results || out); refresh(); }
    };
  }
}

// A small dialog with one text box. Resolves with the text, or null when cancelled.
function askText(title, hint, value = '', ok = 'OK') {
  return new Promise((res) => {
    $('#dlg-body').innerHTML = `<h2>${esc(title)}</h2>${hint ? `<p class="muted small">${esc(hint)}</p>` : ''}<textarea id="ask-text" rows="${value ? 9 : 3}">${esc(value)}</textarea>
      <div class="dlg-actions"><button class="btn ghost" value="">Cancel</button><button type="button" class="btn primary" id="ask-ok">${esc(ok)}</button></div>`;
    let done = false;
    dlg.onclose = () => { if (!done) res(null); };
    $('#ask-ok').onclick = () => { done = true; const v = $('#ask-text').value; dlg.close(); res(v); };
    dlg.showModal();
    $('#ask-text').focus();
  });
}

async function replyDialog(r, text) {
  const recipient = await call('recipientFor', r.id);
  $('#dlg-body').innerHTML = `
    <h2>Reply to ${esc(r.from.name)}</h2>
    ${recipient ? `<p class="muted">Sends on ${recipient.channel === 'whatsapp' ? `WhatsApp to “${esc(recipient.chat)}”` : `email to ${esc(recipient.address)}, in the same thread`}.</p>`
      : `<div class="row" style="margin-bottom:10px"><select id="rp-ch"><option value="whatsapp">WhatsApp</option><option value="email">Email</option></select><input id="rp-to" placeholder="Chat name or email address" style="flex:1"></div>`}
    <label class="sr-only" for="rp-text">Reply text</label><textarea id="rp-text" rows="8">${esc(text)}</textarea>
    <div class="dlg-actions"><button class="btn ghost" value="">Cancel</button><button type="button" class="btn primary" id="rp-send">Send</button></div>`;
  dlg.onclose = null;
  dlg.showModal();
  $('#rp-send').onclick = async () => {
    let to = null;
    if (!recipient) {
      const v = $('#rp-to').value.trim(); const ch = $('#rp-ch').value;
      if (!v) return fieldError($('#rp-to'), ch === 'email' ? 'Type the email address.' : 'Type the WhatsApp chat name.');
      if (ch === 'email' && !validEmail(v)) return fieldError($('#rp-to'), 'That does not look like an email address.');
      to = ch === 'email' ? { channel: 'email', name: v, address: v } : { channel: 'whatsapp', name: v, chat: v };
    }
    $('#rp-send').disabled = true; $('#rp-send').textContent = 'Sending…';
    const result = await run(() => call('replyToRequest', r.id, $('#rp-text').value, to));
    if (result) {
      toastSendResults(result);
      dlg.close();
      refresh();
    } else { $('#rp-send').disabled = false; $('#rp-send').textContent = 'Send'; }
  };
}

function newRequest({ text = '', images = [], files = [] } = {}) {
  const st = { images, files, name: '', ch: 'manual', addr: '' };
  const draw = () => {
    $('#dlg-body').innerHTML = `
      <h2>Add a request</h2>
      <p class="muted">Paste the message or a screenshot (Ctrl+V), or drop pictures or a spreadsheet here.</p>
      <div class="grid2"><label>From<input id="nr-name" placeholder="Name" value="${esc(st.name)}"></label>
        <label>Reply on<div class="row"><select id="nr-ch">${[['manual', 'Nowhere (I will answer)'], ['whatsapp', 'WhatsApp'], ['email', 'Email']].map(([v, t]) => `<option value="${v}" ${st.ch === v ? 'selected' : ''}>${t}</option>`).join('')}</select><input id="nr-addr" placeholder="chat name / email" style="flex:1" value="${esc(st.addr)}" ${st.ch === 'manual' ? 'disabled' : ''}></div></label></div>
      <textarea id="nr-text" rows="6" placeholder="e.g. Need the Guru Purnima satsang from Vadodara, July">${esc(text)}</textarea>
      <div class="thumbs" style="margin-top:8px">${st.images.map((s) => `<img src="${s}">`).join('')}</div>
      <div class="chips" style="margin-top:8px">${st.files.map((f, i) => `<span class="chip">📊 ${esc(baseName(f))}<button type="button" data-rmfile="${i}">✕</button></span>`).join('')}<button type="button" class="btn sm" id="nr-sheet">+ Spreadsheet</button></div>
      <div class="dlg-actions"><button class="btn ghost" value="">Cancel</button><button type="button" class="btn primary" id="nr-go">Add and search</button></div>`;
    const keep = () => { text = $('#nr-text').value; st.name = $('#nr-name').value; st.ch = $('#nr-ch').value; st.addr = $('#nr-addr').value; };
    $('#nr-ch').onchange = () => { keep(); draw(); $('#nr-addr').focus(); };
    $('#nr-sheet').onclick = async () => { keep(); st.files.push(...await call('pick', 'sheet')); draw(); };
    $$('[data-rmfile]').forEach((b) => b.onclick = () => { keep(); st.files.splice(+b.dataset.rmfile, 1); draw(); });
    $('#nr-text').onpaste = async (e) => {
      const img = [...e.clipboardData.items].find((i) => i.type.startsWith('image/'));
      if (img) { e.preventDefault(); text = $('#nr-text').value; st.images.push(await readImage(img.getAsFile())); draw(); }
    };
    $('#nr-go').onclick = async () => {
      const ch = $('#nr-ch').value, addr = $('#nr-addr').value.trim(), name = $('#nr-name').value.trim() || addr || 'Manual';
      if (ch === 'whatsapp' && !addr) return fieldError($('#nr-addr'), 'Type the WhatsApp chat name, or choose “Nowhere”.');
      if (ch === 'email' && !validEmail(addr)) return fieldError($('#nr-addr'), 'Type a valid email address, or choose “Nowhere”.');
      if (!$('#nr-text').value.trim() && !st.images.length && !st.files.length) return fieldError($('#nr-text'), 'Paste the request, a screenshot, or a spreadsheet first.');
      const from = { channel: ch, name, chat: ch === 'whatsapp' ? addr || name : undefined, address: ch === 'email' ? addr : undefined };
      $('#nr-go').disabled = true; $('#nr-go').textContent = 'Reading…';
      const req = await run(() => call('addManualRequest', { text: $('#nr-text').value, images: st.images, files: st.files, from }));
      if (req) { dlg.close(); selReq = req.id; reqFilter = 'all'; go('requests'); }
      else { $('#nr-go').disabled = false; $('#nr-go').textContent = 'Add and search'; }
    };
  };
  draw();
  dlg.onclose = null;
  if (!dlg.open) dlg.showModal();
}
$('#r-new').onclick = () => newRequest();
$('#r-import-wa').onclick = async () => {
  const req = await run(() => call('importWhatsAppChat'));
  if (req) { selReq = req.id; reqFilter = 'all'; renderRequests(); toast('Imported from WhatsApp'); }
  else if (req === undefined) toast('Nothing new in that chat');
};
document.addEventListener('paste', async (e) => {
  if (page !== 'requests' || dlg.open) return;
  const img = [...e.clipboardData.items].find((i) => i.type.startsWith('image/'));
  const text = e.clipboardData.getData('text');
  if (img) newRequest({ images: [await readImage(img.getAsFile())] });
  else if (text && document.activeElement.tagName !== 'INPUT') newRequest({ text });
});

// ---------------------------------------------------------------- find
function renderFind() { return withPreserved(renderFindInner); }
function renderFindInner() {
  const c = S.catalog;
  const age = c.importedAt ? Math.floor((Date.now() - c.importedAt) / 86400000) : null;
  $('#f-stats').innerHTML = c.importedAt
    ? `<div class="row" style="justify-content:space-between"><div><b>${c.rows.toLocaleString()}</b> rows from ${c.files.map(esc).join(', ')} · imported ${new Date(c.importedAt).toLocaleDateString()}
      ${age > 120 ? ` <span class="badge warn">${age} days old — time for a fresh export</span>` : ''}</div>
      <div class="small">${c.sheets.map((s) => `${esc(s.sheet)}: ${Object.entries(s.roles).filter(([k, v]) => k !== 'meta' && v != null && !(Array.isArray(v) && !v.length)).map(([k, v]) => `${k} = ${(Array.isArray(v) ? v : [v]).map((i) => `“${esc(s.headers[i])}”`).join(', ')}`).join(' · ') || 'no named columns, all searched'}`).join('<br>')}</div></div>`
    : '<div class="muted">No catalogue yet. Export the archive database to Excel and import it here (refresh it every few months).</div>';
  const dr = S.status.drives || {};
  const drv = (dr.drives || []).map((d) => {
    const label = driveLabelHtml({ where: d.label || d.root, path: d.root, tape: d.tape ? d.label || d.root : '', network: d.network });
    let meta;
    if (d.tape && d.status !== 'tape-scanned') meta = `<span>⏸ LTO tape, waiting — tapes are never read on their own. Wait until the drive light is steady.</span><button class="btn sm primary" data-tape="${esc(d.root)}">Tape ready — scan</button>`;
    else if (d.status === 'not-ready') meta = `<span>⏳ Not answering (a tape may still be loading)</span><button class="btn sm" data-tape="${esc(d.root)}">Ready — scan</button>`;
    else if (d.network) meta = `<span>NAS share — searched only when you choose it from a request's checklist</span>`;
    else meta = `<span><b>${d.recordings}</b> recordings${d.episodes ? ` · <b>${d.episodes}</b> episodes` : ''} known</span>`;
    return `<div class="drive-card">${label}<div class="dc-meta">${meta}</div></div>`;
  }).join('');
  const loaded = new Set((dr.drives || []).filter((d) => d.tape).map((d) => d.label));
  const away = (dr.tapes || []).filter((t) => !loaded.has(t.label));
  $('#f-stats').innerHTML += `<div style="margin-top:12px"><div class="row" style="justify-content:space-between"><div class="small"><b>${dr.recordings || 0}</b> recordings and <b>${dr.episodes || 0}</b> episodes known on drives and tapes. Disks are scanned when plugged in; <b>LTO tapes only when you press Tape ready</b> (drive light steady).</div>
    <div class="row">${(S.settings.locate.extraRoots || []).map((p) => `<span class="chip">${esc(p)}<button data-rmroot="${esc(p)}" aria-label="Stop scanning ${esc(p)}">✕</button></span>`).join('')}<button class="btn sm" id="f-addroot">+ Folder</button><button class="btn sm" id="f-rescan" title="Rescans disks; tapes are left alone">Rescan disks</button>${(S.catalog.rollbackAvailable || S.catalog.rollback || catalogRollback) ? `<button class="btn sm" id="f-rollback" title="${esc(S.catalog.rollback ? `Back to ${S.catalog.rollback.rows} rows from ${(S.catalog.rollback.files || []).join(', ')}` : 'Back to the previous catalogue')}">Undo last import</button>` : ''}</div></div>
    <div class="drive-cards">${drv || '<span class="muted small">No drives connected</span>'}</div>
    ${away.length ? `<div style="margin-top:12px"><div class="small muted">Remembered tapes (not in the drive now):</div><div class="drive-cards">${away.map((t) => `<div class="drive-card">${driveLabelHtml({ tape: t.label, offline: true })}<div class="dc-meta"><span><b>${t.recordings + t.episodes}</b> items · scanned ${new Date(t.scannedAt).toLocaleDateString()}</span><button class="btn sm ghost" data-forget="${esc(t.label)}" title="Forget this tape">Forget</button></div></div>`).join('')}</div></div>` : ''}</div>`;
  if ($('#f-rollback')) $('#f-rollback').onclick = () => run(async () => {
    const st = await call('rollbackCatalogImport');
    catalogRollback = !!(st.rollbackAvailable || st.rollback);
    await refresh(); toast(`Previous catalogue restored (${st.rows} rows)`);
    doFind();
  });
  $('#f-rescan').onclick = () => run(async () => { const n = await call('rescanDrives'); await refresh(); toast(`${n} recordings known`); doFind(); });
  $('#f-addroot').onclick = () => run(async () => { await call('addDriveRoot'); await refresh(); doFind(); });
  $$('[data-rmroot]').forEach((b) => b.onclick = () => run(async () => { await call('removeDriveRoot', b.dataset.rmroot); await refresh(); }));
  $$('[data-tape]').forEach((b) => b.onclick = () => {
    if (!confirm(`Scan ${b.dataset.tape} now?\n\nOnly if the tape is fully loaded and the drive light is steady (not blinking).`)) return;
    b.disabled = true; b.textContent = 'Scanning…';
    run(async () => { const n = await call('scanTape', b.dataset.tape); await refresh(); toast(`Tape scanned: ${n} recordings`); doFind(); }).finally(() => refresh());
  });
  $$('[data-forget]').forEach((b) => b.onclick = () => confirm(`Forget what tape ${b.dataset.forget} holds?`) && run(async () => { await call('forgetTape', b.dataset.forget); await refresh(); }));
}
let findTimer;
let findRows = [], findQuery = '', catalogRollback = false;
$('#f-q').oninput = () => { clearTimeout(findTimer); findTimer = setTimeout(doFind, 180); };
const FIND_FILTERS = [['all', 'All results'], ['disk', 'On a connected drive'], ['tape', 'On tape'], ['missing', 'Not found on a drive'], ['strong', 'Exact / very likely only']];
function drawFind() {
  const filter = $('#f-filter')?.value || 'all';
  const rows = findRows.filter((r) => filter === 'all' ? true
    : filter === 'disk' ? (r.found || []).some((f) => !f.offline)
    : filter === 'tape' ? (r.found || []).some((f) => f.tape || f.offline)
    : filter === 'missing' ? !(r.found || []).length
    : confidenceOf(r)[0] === 'strong');
  const capped = findRows.length >= 200;
  $('#f-results').innerHTML = `<div class="find-bar"><span class="count">${capped ? '200+ results' : `${findRows.length} result${findRows.length === 1 ? '' : 's'}`}</span>
    ${capped ? '<span class="badge warn">Showing the best 200 — add words (date, place, drive number) to narrow it down</span>' : ''}
    <label style="margin:0">Show <select id="f-filter">${FIND_FILTERS.map(([v, t]) => `<option value="${v}" ${v === filter ? 'selected' : ''}>${t}</option>`).join('')}</select></label>
    ${filter !== 'all' ? `<span class="small muted">${rows.length} of ${findRows.length} shown</span>` : ''}</div>`
    + (rows.length ? matchTable(rows, false, { actions: true, tall: true }) : '<div class="empty">Nothing in this filter. Try “All results”.</div>');
  announce(capped ? '200 or more results. Showing the best 200.' : `${findRows.length} results`);
  $('#f-filter').onchange = drawFind;
  $$('#f-results [data-find-act]').forEach((btn) => btn.onclick = () => findAction(btn.dataset.findAct, rows[+btn.dataset.i]));
}
async function findAction(act, r) {
  if (!r) return;
  const f = (r.found || [])[0];
  if (act === 'copy') {
    if (f?.offline) return toast(`Load tape ${f.tape} first, press Tape ready above, then Copy again.`, true);
    const sources = f ? [f.session || f.path] : r.path && await call('exists', r.path) ? [r.path] : [];
    if (!sources.length) return toast('Not on a connected drive. Plug in the drive shown, or add the folder by hand in New copy.', true);
    if (f && !f.exact) toast('Number found but the date on disk differs — check before copying.', true);
    return newJob({ sources, name: r.kind === 'episode' ? `${r.series} ${r.episodeNo}` : [r.id, r.title].filter(Boolean).join(' ') });
  }
  if (act === 'add') {
    if (!selReq) return toast('Select a request first', true);
    return run(() => call('addChecklistItem', selReq, { row: r }), 'Added to the checklist');
  }
  if (act === 'loc') {
    const locs = (r.locations || []).map((l) => `${l.label.replace(/\s*backup$/i, '')}: ${l.value}`).join(' · ');
    const text = [r.id, r.title || r.event, r.date, locs, f ? f.path : ''].filter(Boolean).join(' · ');
    try { await navigator.clipboard.writeText(text); toast('Location copied'); }
    catch { toast(text); }
  }
}
async function doFind() {
  const q = $('#f-q').value.trim();
  if (!q) { findRows = []; $('#f-results').innerHTML = ''; return; }
  findQuery = q;
  const rows = await call('search', q);
  if (findQuery !== q) return; // a newer search superseded this one
  findRows = rows;
  drawFind();
}
// Catalogue import: preview first when the backend offers it; otherwise say
// plainly that it replaces, and offer rollback only if the backend supports it.
$('#f-import').onclick = async () => {
  const files = await call('pick', 'excel');
  if (!files.length) return;
  let preview = null, previewErr = '';
  try { preview = await call('previewCatalogImport', files); }
  catch (e) { previewErr = String(e.message || e).replace(/^Error invoking remote method 'call': (Error: )?/, ''); }
  const c = S.catalog;
  const names = files.map((f) => f.split(/[\\/]/).pop()).join(', ');
  const mappingOf = (sh) => Object.entries(sh.mapping || {}).filter(([, v]) => v != null && !(Array.isArray(v) && !v.length))
    .map(([k, v]) => `${k} = ${(Array.isArray(v) ? v : [v]).map((h) => `“${esc(h)}”`).join(', ')}`).join(' · ')
    || Object.entries(sh.roles || {}).filter(([, v]) => v != null && !(Array.isArray(v) && !v.length))
      .map(([k, v]) => `${k} = ${(Array.isArray(v) ? v : [v]).map((i) => `“${esc((sh.headers || [])[i] ?? i)}”`).join(', ')}`).join(' · ');
  const detail = preview
    ? `<p><b>${(preview.rows ?? 0).toLocaleString()} rows</b> in ${(preview.sheets || []).length} sheet(s)${preview.diff ? ` (${preview.diff.rowsDelta >= 0 ? '+' : ''}${preview.diff.rowsDelta.toLocaleString()} vs the current catalogue)` : ''}</p>
       ${(preview.sheets || []).map((sh) => `<p class="small">${esc(sh.file ? `${sh.file} · ` : '')}${esc(sh.sheet || sh.name)}: ${(sh.rows ?? 0).toLocaleString()} rows${mappingOf(sh) ? `<br><span class="muted">${mappingOf(sh)}</span>` : ''}</p>`).join('')}
       ${preview.diff?.suspiciousShrink ? '<p class="bad-t"><b>⚠ This is less than half the current catalogue — is it the right file?</b></p>' : ''}
       ${preview.macro ? '<p class="warn-t">⚠ A file contains macros. They are not run; only cell values are read.</p>' : ''}
       ${(preview.warnings || []).length ? `<p class="small warn-t">${preview.warnings.slice(0, 5).map((w) => esc(w.message || w.code || String(w))).join('<br>')}</p>` : ''}`
    : `<p class="muted">The files could not be previewed${previewErr ? `: ${esc(previewErr)}` : ''}. Importing will try again and fail the same way if the file is the problem.</p>`;
  $('#dlg-body').innerHTML = `<h2>Import catalogue?</h2>
    <p><b>${esc(names)}</b> will replace the current catalogue${c.importedAt ? ` (${c.rows.toLocaleString()} rows from ${c.files.map(esc).join(', ')}, imported ${new Date(c.importedAt).toLocaleDateString()})` : ' (none imported yet)'}.</p>
    ${detail}
    <p class="muted small">Open requests are re-matched against the new catalogue. The previous catalogue is kept, so “Undo last import” on this page can bring it back.</p>
    <div class="dlg-actions"><button class="btn ghost" value="">Cancel</button><button type="button" class="btn primary" id="f-import-go">Replace catalogue</button></div>`;
  let committed = false;
  dlg.onclose = () => { if (!committed && preview?.id) call('discardCatalogPreview', preview.id).catch(() => {}); };
  if (!dlg.open) dlg.showModal();
  $('#f-import-go').onclick = async () => {
    $('#f-import-go').disabled = true;
    const st = await run(() => preview?.id ? call('commitCatalogImport', preview.id) : call('importCatalog', files));
    if (!st) { $('#f-import-go').disabled = false; return; }
    committed = true;
    dlg.close();
    catalogRollback = !!(st.rollbackAvailable || st.rollback);
    toast(`Imported ${st.rows.toLocaleString()} rows${catalogRollback ? ' — Undo last import is on the Find page' : ''}`);
    await refresh(); doFind();
  };
};

// ---------------------------------------------------------------- channels
function renderChannels() {
  const st = S.status, se = S.settings;
  const wa = { off: ['Off', ''], loading: ['Loading…', 'warn'], qr: ['Scan the QR code', 'bad'], ready: ['Connected', 'ok'] }[st.whatsapp] || [st.whatsapp, ''];
  $('#wa-status').textContent = wa[0]; $('#wa-status').className = `badge ${wa[1]}`;
  $('#wa-enabled').checked = se.whatsapp.enabled;
  const g = st.gmail;
  $('#gm-status').textContent = (g.status === 'watching' ? `Watching${g.lastCheck ? ' · checked ' + ago(g.lastCheck) : ''}` : g.status === 'error' ? g.error : g.hasPassword || g.google?.signedIn ? 'Not watching' : 'Not set up')
    + (g.deadLetterCount ? ` · ⚠ ${g.deadLetterCount} message(s) set aside unread (still in Gmail, see Activity)` : '');
  $('#gm-status').className = `badge ${g.status === 'watching' ? 'ok' : g.status === 'error' ? 'bad' : ''}`;
  if (document.activeElement.closest?.('#page-channels') == null) {
    $('#gm-user').value = se.email.user; $('#gm-folder').value = se.email.folder; $('#gm-interval').value = se.email.intervalMin; $('#gm-domains').value = se.email.domains;
  }
  $('#gm-watch').checked = se.email.watch;
  $('#gm-pass').placeholder = g.hasPassword ? 'saved — type to replace' : 'xxxx xxxx xxxx xxxx';
  // App Password, or Sign in with Google.
  const google = (se.email.login || 'password') === 'google';
  if (document.activeElement !== $('#gm-login')) $('#gm-login').value = google ? 'google' : 'password';
  $('#gm-google').style.display = $('#gm-login').value === 'google' ? '' : 'none';
  $('#gm-pass-wrap').style.display = $('#gm-login').value === 'google' ? 'none' : '';
  // Signed in with Google, the address is the account's own: nothing to type.
  $('#gm-user-wrap').style.display = $('#gm-login').value === 'google' && g.google?.signedIn ? 'none' : '';
  if (document.activeElement !== $('#gm-cid')) $('#gm-cid').value = se.email.googleClientId || '';
  $('#gm-csecret').placeholder = g.google?.hasClient ? 'saved — type to replace' : 'GOCSPX-…';
  $('#gm-who').textContent = g.google?.signedIn ? `Signed in as ${g.google.email || 'your Google account'} ✓` : 'Not signed in';
  $('#gm-signout').style.display = g.google?.signedIn ? '' : 'none';
  $('#ai-key').placeholder = st.ai.hasKey ? 'key saved — type to replace' : 'Anthropic API key — saved encrypted';
  $('#ai-status').textContent = st.ai.hasKey ? (se.ai.enabled ? 'On' : 'Key saved, off') : 'No key';
  $('#ai-status').className = `badge ${st.ai.hasKey && se.ai.enabled ? 'ok' : ''}`;
  $('#ai-enabled').checked = se.ai.enabled;
}
$('#wa-enabled').onchange = (e) => call('setSettings', { whatsapp: { enabled: e.target.checked } }).then(refresh);
$('#wa-show').onclick = () => call('showWhatsApp');
$('#wa-test').onclick = () => run(() => call('testWhatsApp', $('#wa-test-chat').value.trim()), 'Test sent on WhatsApp');
const saveGmail = async () => {
  if ($('#gm-pass').value) { await call('setSecret', 'gmail', $('#gm-pass').value); $('#gm-pass').value = ''; }
  await call('setSettings', { email: { user: $('#gm-user').value.trim(), folder: $('#gm-folder').value.trim() || 'INBOX', intervalMin: +$('#gm-interval').value || 3, domains: $('#gm-domains').value.trim(), watch: $('#gm-watch').checked } });
  await refresh();
};
$('#gm-save').onclick = () => run(saveGmail, 'Saved');
$('#gm-login').onchange = () => run(async () => {
  // Switching back to the App Password keeps the Google sign-in for later.
  await call('setSettings', { email: { login: $('#gm-login').value } });
  await refresh();
});
$('#gm-signin').onclick = () => run(async () => {
  const id = $('#gm-cid').value.trim();
  if (!id) throw new Error('Load the client JSON file (or paste the client ID) first');
  await call('setSettings', { email: { googleClientId: id, folder: $('#gm-folder').value.trim() || 'INBOX', watch: $('#gm-watch').checked } });
  if ($('#gm-csecret').value) { await call('setSecret', 'googleClient', $('#gm-csecret').value.trim()); $('#gm-csecret').value = ''; }
  toast('Finish signing in on Google’s page in your browser…');
  const email = await call('googleSignIn');
  await refresh();
  toast(`Signed in as ${email} ✓`);
});
$('#gm-json').onclick = () => run(async () => {
  const id = await call('googleLoadClient');
  if (!id) return;
  await refresh();
  toast('Client loaded ✓ Now press Sign in with Google');
});
$('#gm-signout').onclick = () => run(async () => { await call('googleSignOut'); await refresh(); }, 'Signed out of Google');
$('#gm-watch').onchange = () => run(saveGmail);
$('#gm-check').onclick = () => run(async () => { await saveGmail(); const n = await call('checkGmail'); toast(`${n} new email${n === 1 ? '' : 's'} looked at`); });
$('#gm-test').onclick = () => run(async () => { await saveGmail(); await call('testEmail'); }, 'Test email sent');
$('#ai-save').onclick = () => run(async () => { if ($('#ai-key').value) await call('setSecret', 'anthropic', $('#ai-key').value.trim()); $('#ai-key').value = ''; await call('setSettings', { ai: { enabled: $('#ai-enabled').checked } }); await refresh(); }, 'Saved');
$('#ai-enabled').onchange = () => $('#ai-save').click();
$('#ai-test').onclick = () => run(async () => { const r = await call('testClaude'); toast(r.aiError ? `Claude: ${r.aiError}` : `Claude read it: ${r.summary}`, !!r.aiError); });

// ---------------------------------------------------------------- settings
function renderSettings() {
  if (document.activeElement.closest?.('#page-settings')) return;
  const s = S.settings;
  $('#s-conflict').value = s.copy.conflict; $('#s-buffer').value = s.copy.bufferMB; $('#s-verify').checked = s.copy.verify;
  $('#s-autosend').checked = s.notify.autoSend; $('#s-remind').value = s.reminders.afterMin;
  for (const k of ['copyDone', 'copyFailed', 'located', 'notFound', 'requestDone', 'requestPartial']) $(`#t-${k}`).value = S.templates[k];
  renderPhone();
  renderSync();
  renderIgnored();
}

// Verified businesses and ignored senders: never requests.
function renderIgnored() {
  const v = S.settings.whatsapp.verifiedChats || [];
  const ig = S.settings.ignoredSenders || [];
  $('#ig-list').innerHTML = (v.length || ig.length)
    ? [...v.map((c) => `<span class="chip" title="Verified business on WhatsApp">✔ ${esc(c)}<button data-unverify="${esc(c)}" title="Not a business: treat its messages normally">✕</button></span>`),
      ...ig.map((i) => `<span class="chip" title="Ignored ${esc(i.channel)} sender">${i.channel === 'email' ? '✉' : '💬'} ${esc(i.name)}<button data-unignore="${esc(i.key)}" title="Stop ignoring">✕</button></span>`)].join(' ')
    : '<span class="muted small">None yet. Verified businesses are added when WhatsApp shows their badge; tick requests and press “Not a request · ignore sender” to add others.</span>';
  $$('[data-unverify]').forEach((b) => { b.onclick = () => run(async () => { await call('forgetVerified', b.dataset.unverify); await refresh(); }); });
  $$('[data-unignore]').forEach((b) => { b.onclick = () => run(async () => { await call('unignoreSender', b.dataset.unignore); await refresh(); }); });
}

// Other computers (shared Google Drive folder)
async function renderSync() {
  const s = S.settings.sync || {};
  const i = await call('syncInfo');
  const mode = s.mode || 'gmail';
  const typing = ['sy-folder', 'sy-machine'].includes(document.activeElement?.id);
  $('#sy-enabled').checked = !!s.enabled;
  $('#sy-mode').value = mode;
  for (const id of ['#sy-folder', '#sy-browse']) $(id).style.display = mode === 'folder' ? '' : 'none';
  $('#sy-gmail-note').style.display = mode === 'gmail' ? '' : 'none';
  if (!typing) {
    $('#sy-folder').value = s.folder || i.suggested || '';
    $('#sy-machine').value = s.machine || '';
    $('#sy-machine').placeholder = i.hostname;
  }
  $('#sy-status').textContent = !s.enabled ? 'Off' : i.error || !i.ready ? 'Problem' : i.others.length ? `With ${i.others.join(', ')}` : 'On, no other computer yet';
  $('#sy-status').className = `badge ${s.enabled && i.ready && !i.error && i.others.length ? 'ok' : s.enabled && (i.error || !i.ready) ? 'warn' : ''}`;
  const checked = !i.lastPoll ? 'not yet' : ago(i.lastPoll) === 'now' ? 'just now' : `${ago(i.lastPoll)} ago`;
  $('#sy-info').textContent = !s.enabled
    ? (mode === 'folder' ? (i.suggested ? `Google Drive found: ${i.suggested}` : 'Choose a folder that every computer syncs (Google Drive for desktop, OneDrive, a network share).') : '')
    : !i.ready ? (mode === 'gmail' ? 'Save the Gmail address and App Password on the Channels page first.' : 'Choose the shared folder.')
    : i.error ? `Problem: ${i.error}`
    : `Through ${i.where} · last checked ${checked}${i.waiting ? ` · ${i.waiting} update(s) waiting for requests not caught here yet` : ''}${i.unsent ? ` · ${i.unsent} not written yet` : ''}${i.rejected ? ` · ${i.rejected} damaged sync record(s) rejected` : ''}${(i.warnings || []).length ? ` · ${i.warnings.join(' · ')}` : ''}`;
  for (const id of ['#sy-backfill', '#sy-snapshot']) if ($(id)) $(id).disabled = !s.enabled;
  // Ambiguous updates: held until a person picks which request they belong to.
  const ambiguous = s.enabled ? (i.ambiguous || S.sync?.ambiguous || []) : [];
  $('#sy-ambiguous').innerHTML = ambiguous.length ? `<div class="pending-send" role="alert" style="margin-top:10px">
    <h2>Sync updates needing your choice (${ambiguous.length})</h2>
    ${ambiguous.map((a, ai) => `<div class="row" style="margin-top:6px"><span>“${esc(a.note || a.status)}” from ${esc(a.machine || 'another computer')} matches more than one request:</span>
      ${(a.candidates || []).map((cand) => {
        const r = S.requests.find((x) => x.id === cand.id);
        return `<button class="btn sm" data-sy-resolve="${ai}" data-req="${esc(cand.id)}">${esc(r ? `${r.from.name} — ${(r.analysis?.summary || r.text || '').slice(0, 60)}` : cand.id)}</button>`;
      }).join('')}</div>`).join('')}</div>` : '';
  $$('#sy-ambiguous [data-sy-resolve]').forEach((b) => b.onclick = async () => {
    const a = ambiguous[+b.dataset.syResolve];
    const out = await run(() => call('resolveSyncAmbiguity', a.eventId, b.dataset.req), 'Sync update applied to that request');
    if (out) { await refresh(); renderSync(); }
  });
}
const saveSync = () => run(async () => {
  const mode = $('#sy-mode').value;
  const folder = $('#sy-folder').value.trim();
  if ($('#sy-enabled').checked && mode === 'folder' && !folder) { $('#sy-enabled').checked = false; throw new Error('Choose the shared folder first'); }
  await call('setSettings', { sync: { enabled: $('#sy-enabled').checked, mode, folder, machine: $('#sy-machine').value.trim() } });
  await refresh();
});
$('#sy-mode').onchange = saveSync;
$('#sy-enabled').onchange = saveSync;
$('#sy-machine').onchange = saveSync;
$('#sy-folder').onchange = saveSync;
$('#sy-browse').onclick = () => run(async () => { const [d] = await call('pick', 'dest'); if (d) { $('#sy-folder').value = d; await saveSync(); } });
$('#sy-now').onclick = () => run(async () => { const n = await call('syncNow'); toast(n ? `${n} update(s) from other computers` : 'Up to date'); await refresh(); });
$('#sy-backfill').onclick = () => run(async () => {
  const out = await call('syncBackfill');
  toast(`Backfill done: published ${out.published}, applied ${out.changed}`);
  await refresh(); renderSync();
});
$('#sy-snapshot').onclick = () => run(async () => {
  const out = await call('publishSyncSnapshot');
  toast(out.published ? `Published ${out.published} request status(es)` : 'Nothing new to publish');
  await refresh(); renderSync();
});
$('#s-save').onclick = () => run(async () => {
  const templates = {};
  for (const k of ['copyDone', 'copyFailed', 'located', 'notFound', 'requestDone', 'requestPartial']) templates[k] = $(`#t-${k}`).value;
  await call('setSettings', {
    copy: { conflict: $('#s-conflict').value, bufferMB: +$('#s-buffer').value || 4, verify: $('#s-verify').checked },
    notify: { autoSend: $('#s-autosend').checked, templates },
    reminders: { afterMin: +$('#s-remind').value || 60 },
  });
  await refresh();
}, 'Saved');
// Phone remote
async function renderPhone() {
  const s = S.settings.remote || {};
  const p = S.status.phone || {};
  $('#ph-enabled').checked = !!s.enabled;
  if (document.activeElement !== $('#ph-port')) $('#ph-port').value = s.port || 8765;
  $('#ph-status').textContent = !p.on ? 'Off' : p.online ? `${p.online} phone${p.online > 1 ? 's' : ''} connected` : p.paired ? 'On, phone not connected' : 'On, no phone paired';
  $('#ph-status').className = `badge ${p.on && p.online ? 'ok' : ''}`;
  const info = await call('remoteInfo');
  $('#ph-devices').innerHTML = info.devices.map((d) => `<div class="row small"><span>${d.online ? '🟢' : '⚪'} <b>${esc(d.name)}</b> · paired ${new Date(d.pairedAt).toLocaleDateString()} · last seen ${ago(d.lastSeen)}</span><button class="btn sm ghost" data-unpair="${esc(d.id)}">Unpair</button></div>`).join('') || '<div class="small muted">No phone paired yet.</div>';
  $$('[data-unpair]').forEach((b) => { b.onclick = () => confirm('Unpair this phone? It will need a new code to connect again.') && run(() => call('revokePhone', b.dataset.unpair)).then(renderPhone); });
  if (!info.pairing) $('#ph-pairing').innerHTML = '';
}
const savePhone = () => run(async () => { await call('setSettings', { remote: { enabled: $('#ph-enabled').checked, port: +$('#ph-port').value || 8765 } }); await refresh(); });
$('#ph-enabled').onchange = savePhone;
$('#ph-port').onchange = savePhone;
$('#ph-pair').onclick = () => run(async () => {
  if (!S.settings.remote?.enabled) { $('#ph-enabled').checked = true; await savePhone(); await new Promise((r) => setTimeout(r, 300)); }
  const p = await call('startPairing');
  $('#ph-pairing').innerHTML = `<img src="${p.qr}" width="160" height="160" alt="Pairing QR code" style="background:#fff;border-radius:6px">
    <div><div class="small muted">In the phone app: <b>Pair with PC</b> → scan this, or type</div>
    <div style="font-size:30px;letter-spacing:6px;font-weight:600">${esc(p.code)}</div>
    <div class="small muted">PC address: ${esc(p.addresses.join(' or ') || 'no Wi-Fi/LAN address found')} · port ${p.port}<br>The code works once and expires at ${new Date(p.expiresAt).toLocaleTimeString()}.</div></div>`;
});

$('#s-sendto').onclick = () => run(() => call('installSendTo'), 'Added to Send to');
$('#s-data').onclick = () => call('openData');
$('#s-diag').onclick = () => run(async () => { const p = await call('saveDiagnostics'); if (p) toast(`Saved: ${p}`); });

// ---------------------------------------------------------------- activity
function renderActivity() {
  const recovery = (S.stateRecovery || []).map((r) => `<div class="act"><span class="t">${new Date(r.at).toLocaleString()}</span><span>⚠ ${esc(r.file)} was damaged${r.recoveredFrom ? ' and recovered from its backup' : ' and restarted from defaults'}${r.quarantinePath ? ` (damaged copy kept as ${esc(String(r.quarantinePath).split(/[\\/]/).pop())})` : ''}</span></div>`).join('')
    + (S.queueRecovery ? `<div class="act"><span class="t">${new Date(S.queueRecovery.at).toLocaleString()}</span><span>⚠ queue.json was damaged${S.queueRecovery.recoveredFrom ? ' and recovered from its backup' : ' and the queue restarted empty'}</span></div>` : '');
  const dead = (S.gmailDeadLetters || []).map((d) => `<div class="act"><span class="t">${new Date(d.at).toLocaleString()}</span><span>⚠ Gmail dead letter${d.uid != null ? ` (uid ${esc(d.uid)})` : ''}: ${esc(d.reason || '')}${d.error ? ` — ${esc(d.error)}` : ''} The mail is still in Gmail.</span></div>`).join('');
  $('#act').innerHTML = recovery + dead
    + (S.activity.map((a) => `<div class="act"><span class="t">${new Date(a.at).toLocaleString()}</span><span>${esc(a.text)}</span></div>`).join('') || '<div class="empty">Nothing yet</div>');
}

// ---------------------------------------------------------------- wiring
function render() { return withPreserved(renderInner); }
function renderInner() {
  if (!S) return;
  renderQueue();
  renderRequests();
  if (page === 'find') renderFind();
  if (page === 'channels') renderChannels();
  if (page === 'settings') renderSettings();
  if (page === 'activity') renderActivity();
  // Green: connected. Amber: on, not connected yet. Red: needs you. A click opens it.
  const st = S.status;
  const btn = (go, cls, text, title) => `<button class="foot-btn ${cls}" data-foot="${go}" title="${esc(title)}">${text}</button>`;
  const wa = st.whatsapp === 'ready' ? btn('whatsapp', 'ok', '✓ WhatsApp', 'Connected. Click to open the WhatsApp window')
    : st.whatsapp === 'qr' ? btn('whatsapp', 'bad', '! WhatsApp', 'Needs linking: click and scan the QR code')
    : S.settings.whatsapp.enabled ? btn('whatsapp', 'warn', '… WhatsApp', 'Loading. Click to open the WhatsApp window') : '';
  const gm = st.gmail.status === 'watching' ? btn('channels', 'ok', '✓ Gmail', 'Watching. Click for the Gmail settings')
    : st.gmail.status === 'error' ? btn('channels', 'bad', '! Gmail', st.gmail.error || 'Problem') : '';
  const ph = st.phone?.online ? btn('phone', 'ok', '✓ Phone', 'Connected. Click for the phone settings')
    : st.phone?.on && st.phone?.paired ? btn('phone', 'warn', '… Phone', 'Paired, not connected now. Click for the phone settings') : '';
  $('#foot').innerHTML = `<div class="foot-btns">${[wa, gm, ph].filter(Boolean).join('') || btn('channels', '', 'No channels on', 'Set up WhatsApp or Gmail')}</div>v${S.version}`;
}
$('#foot').onclick = (e) => {
  const to = e.target.closest('[data-foot]')?.dataset.foot;
  if (to === 'whatsapp') call('showWhatsApp');
  if (to === 'channels') go('channels');
  if (to === 'phone') { go('settings'); $('#ph-status').closest('.card').scrollIntoView({ behavior: 'smooth', block: 'start' }); }
};
async function refresh() { S = await call('state'); render(); }

window.api.on('queue', (q) => { if (!S) return; S.queue = q; renderQueue(); });
window.api.on('requests', (r) => { if (!S) return; S.requests = r; renderRequests(); });
window.api.on('activity', (a) => { if (!S) return; S.activity = a; if (page === 'activity') renderActivity(); });
window.api.on('status', (st) => { if (!S) return; S.status = st; if (page === 'channels') renderChannels(); render(); });
window.api.on('sends', (sends) => { if (!S) return; S.sends = sends; renderRequests(); renderQueue(); });
window.api.on('intakeRecovery', (items) => { if (!S) return; S.intakeRecovery = items; renderRequests(); });

refresh().then(() => go(page));
setInterval(() => page === 'requests' && renderRequests(), 60000);
