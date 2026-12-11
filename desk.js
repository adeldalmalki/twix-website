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
  const MAX_BYTES = 4_000_000;
  const ALLOWED = ['xls', 'xlsx', 'xlsm', 'csv', 'docx', 'pdf', 'txt'];
  const ALLOWED_TEXT = 'Only .xls, .xlsx, .xlsm, .csv, .docx, .pdf and .txt files are allowed.';

  const $ = (id) => document.getElementById(id);
  let signedIn = false;
  let lastActivity = 0;
  let lastPing = 0;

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

  $('upload-btn').addEventListener('click', async () => {
    activity();
    const file = $('file').files[0];
    const msg = $('upload-msg');
    if (!file) { msg.textContent = 'Choose a file first.'; return; }
    const ext = file.name.includes('.') ? file.name.split('.').pop().toLowerCase() : '';
    if (!ALLOWED.includes(ext)) { msg.textContent = ALLOWED_TEXT; return; }
    if (file.size === 0) { msg.textContent = 'The file is empty.'; return; }
    if (file.size > MAX_BYTES) { msg.textContent = 'File is larger than 4 MB.'; return; }

    $('upload-btn').disabled = true;
    msg.textContent = 'Uploading…';
    try {
      const res = await api('upload', {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream', 'X-Desk-Filename': encodeURIComponent(file.name) },
        body: file,
      });
      if (res.ok) {
        msg.textContent = 'Uploaded.';
        $('file').value = '';
        await loadFiles();
      } else {
        const data = await res.json().catch(() => ({}));
        msg.textContent = data.error || 'Upload failed.';
      }
    } catch (err) {
      if (!(err instanceof SessionEnded)) msg.textContent = 'Upload failed. Try again.';
    } finally {
      $('upload-btn').disabled = false;
    }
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
