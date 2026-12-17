// Desk — client for the private file area. Talks only to /api/desk/* on this site.
// No data is kept in the page except while signed in; it is wiped on sign-out,
// on inactivity, when the session ends, and when the page is left.
(() => {
  'use strict';

  // Refuse to run inside a frame (clickjacking).
  if (window.top !== window.self) {
    window.top.location = window.self.location.href;
    return;
  }

  const IDLE_MS = 15 * 60 * 1000;
  const PING_MS = 4 * 60 * 1000;
  const MAX_BYTES = 4_000_000; // also the most the server takes in one request
  const MAX_PHOTO_BYTES = 10 * 1024 * 1024;
  const PHOTOS = ['jpg', 'jpeg', 'png', 'webp', 'heic'];
  const ALLOWED = ['xls', 'xlsx', 'xlsm', 'csv', 'docx', 'pdf', 'txt', ...PHOTOS];
  const MAX_BATCH = 50;

  const $ = (id) => document.getElementById(id);
  let signedIn = false;
  let lastActivity = 0;
  let lastPing = 0;
  let queue = [];        // files waiting, uploading or finished: { file, key, state, note, pct }
  let uploading = false;

  class SessionEnded extends Error {}

  function show(view) {
    $('view-login').hidden = view !== 'login';
    $('view-files').hidden = view !== 'files';
  }

  function wipe() {
    $('files-body').replaceChildren();
    $('empty').hidden = true;
    $('file').value = '';
    $('pw').value = '';
    $('code').value = '';
    $('upload-msg').textContent = '';
    $('files-msg').textContent = '';
    queue = [];
    $('drop-zone').classList.remove('dragging');
    renderQueue();
  }

  function toLogin(message) {
    signedIn = false;
    wipe();
    $('login-msg').textContent = message || '';
    show('login');
    $('pw').focus();
  }

  async function api(path, options = {}) {
    const res = await fetch('/api/desk/' + path, { credentials: 'same-origin', cache: 'no-store', ...options });
    if (res.status === 401) {
      toLogin('Your session ended. Please sign in again.');
      throw new SessionEnded();
    }
    return res;
  }

  async function signOut(message) {
    toLogin(message || 'Signed out.'); // clear the screen first, then end the session
    try {
      await fetch('/api/desk/logout', {
        method: 'POST', credentials: 'same-origin', cache: 'no-store',
        headers: { 'Content-Type': 'application/json' }, body: '{}',
      });
    } catch { /* cookie still expires on its own */ }
  }

  async function enter() {
    signedIn = true;
    lastActivity = Date.now();
    lastPing = Date.now();
    $('login-msg').textContent = '';
    show('files');
    await loadFiles();
  }

  // ── Inactivity ──────────────────────────────────────────────────────────────
  function activity() {
    if (!signedIn) return;
    lastActivity = Date.now();
    if (lastActivity - lastPing > PING_MS) {
      lastPing = lastActivity;
      api('session').catch(() => {}); // keeps the server-side idle timer in step
    }
  }
  ['mousedown', 'keydown', 'touchstart', 'wheel', 'mousemove'].forEach((ev) =>
    document.addEventListener(ev, activity, { passive: true }));

  setInterval(() => {
    if (signedIn && Date.now() - lastActivity > IDLE_MS) {
      signOut('Signed out after 15 minutes of inactivity.');
    }
  }, 15 * 1000);

  // Never leave file names on screen in the back/forward cache.
  window.addEventListener('pagehide', () => { if (signedIn) wipe(); });
  window.addEventListener('pageshow', (e) => { if (e.persisted) window.location.reload(); });

  // ── Sign in ─────────────────────────────────────────────────────────────────
  $('login-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const password = $('pw').value;
    const code = $('code').value.replace(/\s/g, '');
    if (!password || !/^\d{6}$/.test(code)) {
      $('login-msg').textContent = 'Enter your password and the 6-digit code.';
      return;
    }
    $('login-btn').disabled = true;
    $('login-msg').textContent = 'Signing in…';
    try {
      const res = await fetch('/api/desk/login', {
        method: 'POST', credentials: 'same-origin', cache: 'no-store',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password, code }),
      });
      $('pw').value = '';
      $('code').value = '';
      if (res.ok) await enter();
      else if (res.status === 429) $('login-msg').textContent = 'Too many attempts. Wait 15 minutes and try again.';
      else $('login-msg').textContent = 'Sign-in failed. Check the password and the current code.';
    } catch {
      $('login-msg').textContent = 'Network error. Try again.';
    } finally {
      $('login-btn').disabled = false;
    }
  });

  $('signout').addEventListener('click', () => signOut('Signed out.'));

  // ── Files ───────────────────────────────────────────────────────────────────
  async function loadFiles() {
    try {
      const res = await api('files');
      if (!res.ok) { $('files-msg').textContent = 'Could not load the file list.'; return; }
      const data = await res.json();
      render(Array.isArray(data.files) ? data.files : []);
    } catch (err) {
      if (!(err instanceof SessionEnded)) $('files-msg').textContent = 'Could not load the file list.';
    }
  }

  function render(files) {
    const body = $('files-body');
    body.replaceChildren();
    $('empty').hidden = files.length > 0;
    for (const f of files) {
      const tr = document.createElement('tr');
      const name = cell(f.name);
      name.dir = 'auto';
      const dl = actionButton('Download');
      const rm = actionButton('Delete');
      rm.classList.add('danger');
      dl.addEventListener('click', () => downloadFile(f, [dl, rm]));
      rm.addEventListener('click', () => deleteClick(f, rm, dl));
      const action = document.createElement('td');
      action.className = 'actions';
      action.append(dl, rm);
      tr.append(name, cell(String(f.ext).toUpperCase()), cell(fmtSize(f.size)), cell(fmtDate(f.uploadedAt)), action);
      body.append(tr);
    }
  }

  function cell(text) {
    const td = document.createElement('td');
    td.textContent = text; // always plain text
    return td;
  }

  function actionButton(label) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'link';
    b.textContent = label;
    return b;
  }

  // ── Download: the file is removed from the Desk only once it is known to be saved ──
  async function downloadFile(f, buttons) {
    activity();
    const msg = $('files-msg');
    msg.textContent = '';
    buttons.forEach((b) => { b.disabled = true; });

    // Ask where to save first, while the click is still fresh. Where the browser
    // supports this (Chrome, Edge), the page learns for certain that the file was saved.
    let handle = null;
    if (typeof window.showSaveFilePicker === 'function') {
      try {
        handle = await window.showSaveFilePicker({ suggestedName: f.name });
      } catch (err) {
        if (err && err.name === 'AbortError') {
          msg.textContent = 'Download cancelled. The file is still on the Desk.';
          buttons.forEach((b) => { b.disabled = false; });
          return;
        }
        handle = null; // blocked by the browser or the PC's policy: ordinary download below
      }
    }

    try {
      const res = await api('download?f=' + encodeURIComponent(f.f));
      if (!res.ok) { msg.textContent = 'Download failed. The file is still on the Desk.'; return; }
      const blob = await res.blob();
      if (blob.size !== f.size) { msg.textContent = 'The download was incomplete. The file is still on the Desk.'; return; }

      if (handle) {
        const out = await handle.createWritable();
        try {
          await out.write(blob);
          await out.close(); // resolves only once the file is written to disk
        } catch (err) {
          try { await out.abort(); } catch { /* already closed */ }
          throw err;
        }
        await deleteFile(f, buttons, 'Saved to your computer and removed from the Desk.');
        return;
      }

      // An ordinary download gives the page no proof that it was saved, so the file stays.
      saveWithLink(blob, f.name);
      msg.textContent = "Downloaded. This browser can't confirm the file was saved, so it is still on the Desk. Check it, then use Delete.";
    } catch (err) {
      if (!(err instanceof SessionEnded)) msg.textContent = 'Saving failed. The file is still on the Desk.';
    } finally {
      buttons.forEach((b) => { b.disabled = false; });
    }
  }

  function saveWithLink(blob, name) {
    const href = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = href;
    a.download = name;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(href), 10_000);
  }

  // ── Delete: first click arms the button, a second click within 5 s deletes ──
  function deleteClick(f, rm, dl) {
    activity();
    if (rm.dataset.armed !== '1') {
      rm.dataset.armed = '1';
      rm.textContent = 'Confirm delete';
      rm.classList.add('armed');
      rm.disarmTimer = setTimeout(() => disarm(rm), 5000);
      return;
    }
    disarm(rm);
    deleteFile(f, [dl, rm], 'Deleted from the Desk.');
  }

  function disarm(rm) {
    clearTimeout(rm.disarmTimer);
    rm.dataset.armed = '';
    rm.textContent = 'Delete';
    rm.classList.remove('armed');
  }

  async function deleteFile(f, buttons, okMessage) {
    const msg = $('files-msg');
    buttons.forEach((b) => { b.disabled = true; });
    try {
      const res = await api('delete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ f: f.f }),
      });
      if (res.ok) {
        msg.textContent = okMessage;
        await loadFiles();
        return;
      }
      msg.textContent = okMessage.startsWith('Saved')
        ? 'Saved to your computer, but it could not be removed from the Desk. Use Delete.'
        : 'Could not delete the file. Try again.';
    } catch (err) {
      if (!(err instanceof SessionEnded)) {
        msg.textContent = okMessage.startsWith('Saved')
          ? 'Saved to your computer, but it could not be removed from the Desk. Use Delete.'
          : 'Could not delete the file. Try again.';
      }
    } finally {
      buttons.forEach((b) => { b.disabled = false; });
    }
  }

  // ── Upload: pick or drop several files, check them, then send one after another ──
  function precheck(file) {
    const ext = file.name.includes('.') ? file.name.split('.').pop().toLowerCase() : '';
    if (!ALLOWED.includes(ext)) return 'type not allowed (' + ALLOWED.map((e) => '.' + e).join(' ') + ')';
    if (file.size === 0) return 'the file is empty';
    if (PHOTOS.includes(ext)) return file.size > MAX_PHOTO_BYTES ? 'larger than 10 MB' : null;
    if (file.size > MAX_BYTES) return 'larger than 4 MB';
    return null;
  }

  function addFiles(files, folders = 0) {
    if (uploading || !signedIn) return;
    activity();
    let tooMany = 0;
    for (const file of files) {
      const key = file.name + '|' + file.size + '|' + file.lastModified;
      if (queue.some((q) => q.key === key && (q.state === 'ready' || q.state === 'skipped'))) continue; // already listed
      const problem = precheck(file);
      if (!problem && queue.filter((q) => q.state === 'ready').length >= MAX_BATCH) { tooMany += 1; continue; }
      queue.push({ file, key, state: problem ? 'skipped' : 'ready', note: problem || '', pct: 0 });
    }
    $('file').value = '';
    renderQueue();
    const notes = [];
    if (tooMany) notes.push(`${tooMany} not added: at most ${MAX_BATCH} files per batch.`);
    if (folders) notes.push("Folders can't be uploaded; drop the files themselves.");
    $('upload-msg').textContent = notes.join(' ');
  }

  function renderQueue() {
    const list = $('queue');
    list.replaceChildren();
    for (const q of queue) {
      const li = document.createElement('li');
      li.className = 'q-' + q.state;
      const name = document.createElement('span');
      name.className = 'q-name';
      name.dir = 'auto';
      name.textContent = q.file.name;
      const size = document.createElement('span');
      size.className = 'q-size';
      size.textContent = fmtSize(q.file.size);
      const status = document.createElement('span');
      status.className = 'q-status';
      status.textContent = statusText(q);
      li.append(name, size, status);
      list.append(li);
    }
    const ready = queue.filter((q) => q.state === 'ready').length;
    $('upload-btn').textContent = ready > 1 ? `Upload ${ready} files` : 'Upload';
    $('upload-btn').disabled = uploading || ready === 0;
    $('clear-btn').hidden = queue.length === 0;
    $('clear-btn').disabled = uploading;
    $('file').disabled = uploading;
  }

  function statusText(q) {
    switch (q.state) {
      case 'ready': return 'Ready';
      case 'skipped': return 'Skipped: ' + q.note;
      case 'uploading': return 'Uploading… ' + q.pct + '%';
      case 'done': return 'Uploaded ✓';
      case 'failed': return 'Failed: ' + q.note;
      default: return '';
    }
  }

  // One request per file, except that a photo over MAX_BYTES goes up in parts
  // (Vercel refuses requests over 4.5 MB) and the server joins them.
  async function uploadOne(file, onProgress) {
    const headers = { 'X-Desk-Filename': encodeURIComponent(file.name) };
    const progress = (sent) => onProgress(Math.round((sent / file.size) * 100));
    if (file.size <= MAX_BYTES) return send(file, headers, progress);

    headers['X-Desk-Size'] = String(file.size);
    let result;
    for (let start = 0, part = 1; start < file.size; start += MAX_BYTES, part += 1) {
      headers['X-Desk-Part'] = String(part);
      result = await send(file.slice(start, start + MAX_BYTES), headers, (sent) => progress(start + sent));
      if (result.status !== 202 || !signedIn) break; // 202 = part received, send the next one
      activity();
      headers['X-Desk-Upload'] = result.upload;
    }
    return result;
  }

  // XMLHttpRequest (not fetch) so each file can report upload progress.
  function send(body, headers, onSent) {
    return new Promise((resolve) => {
      const xhr = new XMLHttpRequest();
      xhr.open('POST', '/api/desk/upload');
      xhr.timeout = 300_000;
      xhr.setRequestHeader('Content-Type', 'application/octet-stream');
      for (const [name, value] of Object.entries(headers)) xhr.setRequestHeader(name, value);
      xhr.upload.onprogress = (e) => { if (e.lengthComputable) onSent(e.loaded); };
      xhr.onload = () => {
        let data = {};
        try { data = JSON.parse(xhr.responseText); } catch { /* not JSON */ }
        resolve({ status: xhr.status, error: data.error, upload: data.upload });
      };
      xhr.onerror = () => resolve({ status: 0 });
      xhr.ontimeout = () => resolve({ status: 0 });
      xhr.send(body);
    });
  }

  async function uploadBatch() {
    const items = queue.filter((q) => q.state === 'ready');
    if (uploading || !items.length) return;
    uploading = true;
    let done = 0;
    let failed = 0;
    for (const [i, q] of items.entries()) {
      if (!signedIn) break;
      q.state = 'uploading';
      q.pct = 0;
      $('upload-msg').textContent = `Uploading ${i + 1} of ${items.length}…`;
      renderQueue();
      const r = await uploadOne(q.file, (pct) => { q.pct = pct; renderQueue(); });
      activity(); // an upload in progress counts as activity
      if (r.status === 401) {
        uploading = false;
        toLogin(`Your session ended during the upload: ${done} of ${items.length} files were uploaded. Sign in again to upload the rest.`);
        return;
      }
      if (r.status === 201) {
        q.state = 'done';
        done += 1;
      } else {
        q.state = 'failed';
        q.note = r.error || (r.status ? 'upload failed' : 'network error');
        failed += 1;
      }
      renderQueue();
    }
    uploading = false;
    if (!signedIn) return; // signed out mid-batch: the screen is already cleared
    renderQueue();
    $('upload-msg').textContent = `Uploaded ${done} of ${items.length} file${items.length === 1 ? '' : 's'}.`
      + (failed ? ` ${failed} failed; see the list above.` : '');
    if (done) await loadFiles();
  }

  $('file').addEventListener('change', () => addFiles([...$('file').files]));
  $('upload-btn').addEventListener('click', () => { activity(); uploadBatch(); });
  $('clear-btn').addEventListener('click', () => {
    if (uploading) return;
    queue = [];
    $('upload-msg').textContent = '';
    renderQueue();
  });

  // Drag and drop: the upload panel is the drop zone. Anywhere else, a dropped
  // file is ignored instead of the browser opening it in place of the Desk.
  const zone = $('drop-zone');
  let dragDepth = 0;
  const isFileDrag = (e) => !!e.dataTransfer && [...e.dataTransfer.types].includes('Files');
  window.addEventListener('dragover', (e) => {
    if (!isFileDrag(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = signedIn && !uploading && zone.contains(e.target) ? 'copy' : 'none';
  });
  window.addEventListener('drop', (e) => { if (isFileDrag(e)) e.preventDefault(); });
  zone.addEventListener('dragenter', (e) => {
    if (!isFileDrag(e) || !signedIn || uploading) return;
    dragDepth += 1;
    zone.classList.add('dragging');
  });
  zone.addEventListener('dragleave', () => {
    dragDepth = Math.max(0, dragDepth - 1);
    if (!dragDepth) zone.classList.remove('dragging');
  });
  zone.addEventListener('drop', (e) => {
    dragDepth = 0;
    zone.classList.remove('dragging');
    if (!isFileDrag(e)) return;
    e.preventDefault();
    const files = [];
    let folders = 0;
    const items = e.dataTransfer.items ? [...e.dataTransfer.items] : [];
    if (items.length) {
      for (const item of items) {
        if (item.kind !== 'file') continue;
        const entry = item.webkitGetAsEntry ? item.webkitGetAsEntry() : null;
        if (entry && entry.isDirectory) { folders += 1; continue; }
        const file = item.getAsFile();
        if (file) files.push(file);
      }
    } else {
      files.push(...e.dataTransfer.files);
    }
    addFiles(files, folders);
  });

  function fmtSize(n) {
    if (!Number.isFinite(n)) return '';
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
    return (n / (1024 * 1024)).toFixed(2) + ' MB';
  }

  function fmtDate(v) {
    const d = new Date(v);
    return Number.isNaN(d.getTime()) ? '' : d.toLocaleString();
  }

  // ── Start ───────────────────────────────────────────────────────────────────
  (async () => {
    try {
      const res = await fetch('/api/desk/session', { credentials: 'same-origin', cache: 'no-store' });
      if (res.ok) await enter();
      else toLogin('');
    } catch {
      toLogin('Could not reach the server.');
    }
  })();
})();
