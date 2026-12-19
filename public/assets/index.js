
'use strict';

const $ = (id) => document.getElementById(id);
let me = null;
let allUsers = [];
let lastFocus = null;

function showMsg(el, text, ok) {
  el.textContent = text || '';
  el.className = 'msg' + (text ? (ok ? ' ok' : ' err') : '');
}

function fmtDate(v) {
  if (!v) return '—';
  const d = new Date(v);
  return isNaN(d) ? '—' : d.toLocaleString('es-MX', { dateStyle: 'short', timeStyle: 'short' });
}
function syncThemeBtn() {
  const light = document.documentElement.dataset.theme === 'light';
  $('theme-btn').textContent = light ? 'Tema oscuro' : 'Tema claro';
  $('theme-btn').setAttribute('aria-label', light ? 'Cambiar a tema oscuro' : 'Cambiar a tema claro');
}
syncThemeBtn();
$('theme-btn').addEventListener('click', () => {
  const next = document.documentElement.dataset.theme === 'light' ? 'dark' : 'light';
  document.documentElement.dataset.theme = next;
  try { localStorage.setItem('perseus_theme', next); } catch (_) {}
  syncThemeBtn();
});
$('li-show').addEventListener('change', (e) => { $('li-pass').type = e.target.checked ? 'text' : 'password'; });
$('cu-show').addEventListener('change', (e) => { $('cu-pass').type = e.target.checked ? 'text' : 'password'; });
$('cu-generate').addEventListener('click', () => {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';
  const bytes = new Uint8Array(14); crypto.getRandomValues(bytes);
  $('cu-pass').value = Array.from(bytes, (b) => chars[b % chars.length]).join('');
  $('cu-pass').type = 'text'; $('cu-show').checked = true;
  showMsg($('create-msg'), 'Contraseña temporal generada. Cópiala y entrégala por un canal seguro.', true);
});
$('cu-copy').addEventListener('click', async () => {
  try { await navigator.clipboard.writeText($('cu-pass').value); showMsg($('create-msg'), 'Contraseña copiada.', true); }
  catch (_) { $('cu-pass').select(); showMsg($('create-msg'), 'No se pudo copiar automáticamente; cópiala manualmente.'); }
});

async function api(path, method, body) {
  const res = await fetch(path, {
    method: method || 'GET',
    headers: { 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  let data = null;
  try { data = await res.json(); } catch (_) { /* sin cuerpo JSON */ }
  if (!res.ok) throw new Error((data && data.error) || ('Error ' + res.status));
  return data;
}

function render(status) {
  $('waking-card').classList.add('hidden');
  $('setup-card').classList.toggle('hidden', !status.setupNeeded);
  $('login-card').classList.toggle('hidden', status.setupNeeded || status.loggedIn);
  $('app-card').classList.toggle('hidden', !status.loggedIn);
  $('admin-card').classList.toggle('hidden', !status.loggedIn || !status.user || status.user.role !== 'admin' || Boolean(status.user.must_change_password));
  if (status.loggedIn && status.user) {
    me = status.user;
    $('must-change').classList.toggle('hidden', !status.user.must_change_password);
    $('open-viewer').disabled = Boolean(status.user.must_change_password);
    $('welcome').textContent = 'Hola, ' + (status.user.display_name || status.user.username);
    if (status.user.role === 'admin' && !status.user.must_change_password) loadUsers();
  }
}

async function refresh() {
  $('waking-card').classList.remove('hidden');
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 20000);
    const res = await fetch('/api/status', { signal: ctrl.signal });
    clearTimeout(timer);
    if (!res.ok) throw new Error('Error ' + res.status);
    render(await res.json());
  } catch (e) {
    $('waking-card').innerHTML = 'No se pudo contactar al servidor. <button type="button" class="secondary" id="retry-btn">Reintentar</button>';
    $('retry-btn').addEventListener('click', () => location.reload());
  }
}

async function loadUsers() {
  try {
    const data = await api('/api/admin/users');
    allUsers = data.users;
    renderUsers();
    loadAudit();
  } catch (e) {
    showMsg($('admin-msg'), e.message);
  }
}

async function loadAudit() {
  try {
    const data = await api('/api/admin/audit');
    const ul = $('audit-list');
    ul.innerHTML = '';
    if (!data.events.length) { ul.innerHTML = '<li>Sin eventos todavía.</li>'; return; }
    const labels = { login_ok:'Inicio de sesión', login_failed:'Inicio fallido', logout:'Cierre de sesión',
      user_created:'Usuario creado', user_deactivated:'Usuario desactivado', user_activated:'Usuario reactivado',
      password_reset:'Contraseña restablecida', password_changed:'Contraseña cambiada',
      user_promoted_admin:'Promovido a administrador', user_demoted_admin:'Degradado a usuario', setup_admin:'Administrador inicial creado',
      template_shared_published:'Plantilla de equipo publicada', template_shared_updated:'Plantilla de equipo actualizada',
      template_shared_deleted:'Plantilla de equipo eliminada' };
    const detailTxt = (d) => d ? ' · ' + String(d).replace(/\(depth\)$/, '(Profundidad)').replace(/\(time\)$/, '(Tiempo)').replace(/^rol admin$/, 'rol: administrador').replace(/^rol user$/, 'rol: usuario') : '';
    for (const ev of data.events) {
      const li = document.createElement('li');
      li.textContent = fmtDate(ev.created_at) + ' · ' + (labels[ev.action] || ev.action) +
        (ev.actor_username ? ' · por ' + ev.actor_username : '') +
        (ev.target_username ? ' · sobre ' + ev.target_username : '') +
        detailTxt(ev.detail) +
        (ev.ip ? ' · IP ' + ev.ip : '');
      ul.appendChild(li);
    }
  } catch (_) { /* la auditoría no bloquea el panel */ }
}

function renderUsers() {
  const q = ($('user-search').value || '').toLowerCase().trim();
  const tb = $('users-body');
  tb.innerHTML = '';
  const list = allUsers.filter((u) => !q || (u.username + ' ' + u.display_name + ' ' + u.role).toLowerCase().includes(q));
  if (!list.length) {
    tb.innerHTML = '<tr><td colspan="7">Ningún usuario coincide con la búsqueda.</td></tr>';
    return;
  }
  for (const u of list) {
    const tr = document.createElement('tr');
    const isMe = me && u.id === me.id;
    tr.innerHTML =
      '<td data-label="Usuario">' + esc(u.username) + '</td>' +
      '<td data-label="Nombre">' + esc(u.display_name) + '</td>' +
      '<td data-label="Rol"><span class="badge' + (u.role === 'admin' ? ' admin' : '') + '">' + (u.role === 'admin' ? 'Administrador' : 'Usuario') + '</span></td>' +
      '<td data-label="Estado">' + (u.active ? 'Activo' : '<span class="badge off">Inactivo</span>') + (u.must_change_password ? ' <span class="badge">Debe cambiar contraseña</span>' : '') + '</td>' +
      '<td data-label="Alta">' + esc(fmtDate(u.created_at)) + '</td>' +
      '<td data-label="Último acceso">' + esc(fmtDate(u.last_login_at)) + '</td>' +
      '<td data-label="Acciones"></td>';
    const td = tr.lastElementChild;
    const mkBtn = (text, cls, fn) => {
      const b = document.createElement('button');
      b.type = 'button'; b.className = 'mini ' + cls; b.textContent = text;
      b.onclick = async () => { b.disabled = true; try { await fn(); } finally { b.disabled = false; } };
      td.appendChild(b);
    };
    if (!isMe) mkBtn('Restablecer contraseña', 'secondary', async () => openResetModal(u));
    if (!isMe) mkBtn(u.role === 'admin' ? 'Degradar a usuario' : 'Promover a administrador', 'secondary', async () => {
      const role = u.role === 'admin' ? 'user' : 'admin';
      if (!confirm('¿' + (role === 'admin' ? 'Promover a administrador' : 'Degradar a usuario') + ' a ' + u.username + '?')) return;
      try {
        await api('/api/admin/users/' + u.id + '/role', 'POST', { role });
        showMsg($('admin-msg'), 'Rol de ' + u.username + ' actualizado.', true);
        loadUsers();
      } catch (e) { showMsg($('admin-msg'), e.message); }
    });
    if (!isMe) mkBtn(u.active ? 'Desactivar' : 'Reactivar', u.active ? 'danger' : 'secondary', async () => {
      if (u.active && !confirm('¿Desactivar a ' + u.username + '? Se cerrarán sus sesiones y no podrá entrar hasta reactivarlo.')) return;
      try {
        await api('/api/admin/users/' + u.id + (u.active ? '/deactivate' : '/activate'), 'POST');
        showMsg($('admin-msg'), 'Usuario ' + u.username + (u.active ? ' desactivado.' : ' reactivado.'), true);
        loadUsers();
      } catch (e) { showMsg($('admin-msg'), e.message); }
    });
    tb.appendChild(tr);
  }
}
$('user-search').addEventListener('input', renderUsers);

let resetTarget = null;
function openResetModal(u) {
  resetTarget = u;
  $('reset-who').textContent = 'Usuario: ' + u.username + '. Al restablecer se cerrarán todas sus sesiones.';
  $('reset-form').reset();
  $('rp-new').type = 'password';
  $('rp-confirm').type = 'password';
  showMsg($('reset-msg'), '');
  lastFocus = document.activeElement;
  $('reset-overlay').classList.remove('hidden');
  $('rp-new').focus();
}
function closeResetModal() {
  resetTarget = null;
  $('reset-overlay').classList.add('hidden');
  $('reset-form').reset();
  if (lastFocus && lastFocus.focus) lastFocus.focus();
}
$('reset-overlay').addEventListener('keydown', (ev) => {
  if (ev.key !== 'Tab') return;
  const items = Array.from($('reset-overlay').querySelectorAll('input, button')).filter((x) => !x.disabled);
  if (!items.length) return;
  const first = items[0], last = items[items.length - 1];
  if (ev.shiftKey && document.activeElement === first) { ev.preventDefault(); last.focus(); }
  else if (!ev.shiftKey && document.activeElement === last) { ev.preventDefault(); first.focus(); }
});
$('rp-cancel').addEventListener('click', closeResetModal);
$('reset-overlay').addEventListener('click', (ev) => { if (ev.target === $('reset-overlay')) closeResetModal(); });
document.addEventListener('keydown', (ev) => {
  if (ev.key === 'Escape' && !$('reset-overlay').classList.contains('hidden')) closeResetModal();
});
$('rp-show').addEventListener('change', (ev) => {
  const t = ev.target.checked ? 'text' : 'password';
  $('rp-new').type = t;
  $('rp-confirm').type = t;
});
$('reset-form').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  if (!resetTarget) return;
  if ($('rp-new').value !== $('rp-confirm').value) {
    showMsg($('reset-msg'), 'La contraseña nueva y su confirmación no coinciden.');
    return;
  }
  const btn = $('rp-submit');
  btn.disabled = true;
  btn.textContent = 'Restableciendo…';
  try {
    await api('/api/admin/users/' + resetTarget.id + '/reset-password', 'POST', { password: $('rp-new').value });
    showMsg($('admin-msg'), 'Contraseña de ' + resetTarget.username + ' restablecida.', true);
    closeResetModal();
  } catch (e) { showMsg($('reset-msg'), e.message); }
  btn.disabled = false;
  btn.textContent = 'Restablecer';
});

function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

$('setup-form').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const btn = ev.target.querySelector('button');
  btn.disabled = true;
  btn.textContent = 'Creando…';
  try {
    const data = await api('/api/setup', 'POST', {
      username: $('su-user').value.trim(),
      displayName: $('su-name').value.trim(),
      password: $('su-pass').value,
      setupToken: $('su-token').value,
    });
    showMsg($('setup-msg'), 'Administrador creado. Bienvenido.', true);
    location.href = '/viewer';
    return;
  } catch (e) { showMsg($('setup-msg'), e.message); }
  btn.disabled = false;
  btn.textContent = 'Crear administrador y entrar';
});

$('login-form').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const btn = ev.target.querySelector('button');
  btn.disabled = true;
  btn.textContent = 'Entrando…';
  try {
    const data = await api('/api/auth/login', 'POST', {
      username: $('li-user').value.trim(),
      password: $('li-pass').value,
    });
    if (data.user && data.user.must_change_password) { refresh(); btn.disabled = false; btn.textContent = 'Entrar'; return; }
    location.href = '/viewer';
    return;
  } catch (e) { showMsg($('login-msg'), e.message); }
  btn.disabled = false;
  btn.textContent = 'Entrar';
});

$('change-form').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const btn = ev.target.querySelector('button');
  btn.disabled = true;
  try {
    const data = await api('/api/auth/change-password', 'POST', {
      currentPassword: $('cp-current').value,
      newPassword: $('cp-new').value,
      confirm: $('cp-confirm').value,
    });
    showMsg($('change-msg'), data.message || 'Contraseña actualizada.', true);
    ev.target.reset();
    refresh();
  } catch (e) { showMsg($('change-msg'), e.message); }
  btn.disabled = false;
});

$('create-form').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const btn = ev.target.querySelector('button[type=submit]');
  const roleLabel = $('cu-role').value === 'admin' ? 'Administrador' : 'Usuario';
  if (!confirm('Crear cuenta ' + $('cu-user').value.trim() + ' (' + $('cu-name').value.trim() + ') como ' + roleLabel + '. Deberá cambiar la contraseña temporal al entrar. ¿Continuar?')) return;
  btn.disabled = true;
  try {
    const data = await api('/api/admin/users', 'POST', {
      username: $('cu-user').value.trim(),
      displayName: $('cu-name').value.trim(),
      password: $('cu-pass').value,
      role: $('cu-role').value,
    });
    showMsg($('create-msg'), 'Usuario ' + data.user.username + ' creado.', true);
    ev.target.reset();
    loadUsers();
  } catch (e) { showMsg($('create-msg'), e.message); }
  btn.disabled = false;
});

$('logout-btn').addEventListener('click', async () => {
  try { await api('/api/auth/logout', 'POST'); } catch (_) { /* igual se sale */ }
  // Limpieza al salir (PC compartida): fuera la cáscara offline del
  // visor; lo guardado por usuario (plantillas locales/autoguardado)
  // no se borra, va por clave de cada usuario y otro no lo ve.
  try {
    if ('caches' in window) {
      const keys = await caches.keys();
      await Promise.all(keys.filter((k) => k.startsWith('perseus-shell-')).map((k) => caches.delete(k)));
    }
  } catch (_) { /* salir igual */ }
  me = null;
  $('login-form').reset();
  refresh();
});

$('open-viewer').addEventListener('click', () => { location.href = '/viewer'; });

refresh();
