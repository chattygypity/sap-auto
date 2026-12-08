import { loadProfile, saveProfile, clearProfile, saveUpload, removeUpload, loadUploads, releaseUpload, discardDraft } from './store.js';
import { decodePhoto, fullFrame, isCropped, preparePhoto } from './photo.js';
import { assessAiReadings } from './review.js';
import { supabase } from '../supabase.js';
import './styles.css';

const $ = id => document.getElementById(id);
const screen = $('screen');
const dialog = $('capture');
const proofDialog = $('proof-preview');
const proofContent = $('proof-content');
const confirmDialog = $('confirm-box');
const kilometers = new Intl.NumberFormat('id-ID');
const clock = new Intl.DateTimeFormat('id-ID', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Makassar' });
const labels = { WAITING: 'Menunggu berangkat', ACTIVE: 'Dalam perjalanan',
  REVIEW: 'Selesai · Perlu ditinjau', VERIFIED: 'Selesai · Tervalidasi', CANCELLED: 'Dibatalkan' };
const assignmentLabels = { PENDING: 'Menunggu persetujuan', APPROVED: 'Disetujui', REJECTED: 'Ditolak', CANCELLED: 'Dibatalkan', EXPIRED: 'Kedaluwarsa' };
const statusTone = { ACTIVE: 'info', REVIEW: 'pending', VERIFIED: 'positive', APPROVED: 'positive',
  PENDING: 'pending', REJECTED: 'negative', WAITING: 'pending' };
let data, uploads = [], online = false, loading = false, mode = 'driver', photo, capture;
let selection = fullFrame, drag, savingPhoto = false;
const offlineOwner = 'sap-auto-web-odometer-owner';
let session, authGeneration = 0, refreshAgain = false, installPrompt;
let retryTimer, retryCount = 0;
let reviewFilter = 'all';
let reviewQuery = '';
const openTripDetails = new Set();

function el(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

const iconPaths = {
  camera: 'M3 6h4l2-2h6l2 2h4v13H3z M15 12.5a3 3 0 1 1-6 0 3 3 0 1 1 6 0',
  route: 'M7 5a2 2 0 1 1-4 0 2 2 0 1 1 4 0 M21 19a2 2 0 1 1-4 0 2 2 0 1 1 4 0 M7 5h10a3.5 3.5 0 0 1 0 7H7a3.5 3.5 0 0 0 0 7h10',
  send: 'M22 2 7 17 M22 2 15 22l-4-9-9-4z',
  clock: 'M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0 M12 6v6l4 2',
  key: 'M10 14a6 6 0 1 0-1.5-4L3 15.5V21h5v-3h3v-3z M16 6h.01',
  inbox: 'M3 14l3-9h12l3 9v6H3z M3 14h5l2 2h4l2-2h5',
  warning: 'M12 3 2 21h20L12 3z M12 9v5m0 3h.01',
  check: 'M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0 M7 12l3 3 7-7',
  car: 'M4 17v3m16-3v3M3 12l3-7h12l3 7v5H3z M3 12h18M7 14h1m8 0h1',
  list: 'M8 5H4v16h16V5h-4 M8 3h8v4H8z M8 12h8m-8 4h8',
  inspect: 'M17 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0 M15 15l6 6 M7 11h6m-3-3v6',
  save: 'M4 3h13l3 3v15H4z M8 3v6h8V3 M8 21v-8h8v8'
};

function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('class', 'odo-icon');
  const path = document.createElementNS(svg.namespaceURI, 'path');
  path.setAttribute('d', iconPaths[name]);
  svg.append(path);
  return svg;
}

function withIcon(node, name) {
  node.classList.add('with-icon');
  node.prepend(icon(name));
  return node;
}

function sectionTitle(title, symbol) {
  return withIcon(el('h2', title), symbol);
}

function card(title, ...children) {
  const node = el('section', undefined, 'card');
  if (title) node.append(el('h2', title));
  node.append(...children);
  return node;
}

function badge(text, tone = 'neutral') { return el('span', text, 'badge ' + tone); }
function km(value) { return Number.isInteger(value) ? kilometers.format(value) + ' km' : '—'; }
function time(value) { return value ? clock.format(new Date(value)) + ' WITA' : ''; }

function notice(message = '', error = false) {
  $('notice').hidden = !message;
  $('notice').textContent = message;
  $('notice').classList.toggle('error', error);
}

function confirmAction({ title = 'Konfirmasi', message, confirmLabel = 'Lanjutkan' }) {
  return new Promise(resolve => {
    if (!confirmDialog || typeof confirmDialog.showModal !== 'function') {
      resolve(window.confirm(message));
      return;
    }
    $('confirm-title').textContent = title;
    $('confirm-desc').textContent = message;
    $('confirm-ok').textContent = confirmLabel;
    const finish = result => {
      $('confirm-ok').onclick = null;
      $('confirm-cancel').onclick = null;
      confirmDialog.oncancel = null;
      if (confirmDialog.open) confirmDialog.close();
      resolve(result);
    };
    $('confirm-ok').onclick = () => finish(true);
    $('confirm-cancel').onclick = () => finish(false);
    confirmDialog.oncancel = event => { event.preventDefault(); finish(false); };
    confirmDialog.showModal();
    $('confirm-cancel').focus();
  });
}

// Header overflow menu (mobile)
const menuToggle = $('menu-toggle');
const menuWrap = $('bar-menu-wrap');
function closeMenu() {
  menuWrap?.classList.remove('is-open');
  menuToggle?.setAttribute('aria-expanded', 'false');
}
menuToggle?.addEventListener('click', event => {
  event.stopPropagation();
  const next = !menuWrap.classList.contains('is-open');
  menuWrap.classList.toggle('is-open', next);
  menuToggle.setAttribute('aria-expanded', String(next));
});
document.addEventListener('pointerdown', event => {
  if (menuWrap?.classList.contains('is-open') && !menuWrap.contains(event.target)) closeMenu();
});
document.addEventListener('keydown', event => {
  if (event.key === 'Escape') closeMenu();
});

function button(text, action, className) {
  const result = el('button', text, className);
  result.type = 'button';
  result.addEventListener('click', () => perform(result, action));
  return result;
}

async function perform(control, action) {
  control.disabled = true;
  notice();
  try { await action(); } catch (error) { notice(error.message, true); }
  finally { control.disabled = false; }
}

function form(label, action, ...fields) {
  const node = el('form');
  const submit = el('button', label);
  submit.type = 'submit';
  node.append(...fields, submit);
  node.addEventListener('submit', event => {
    event.preventDefault();
    perform(submit, () => action(Object.fromEntries(new FormData(node))));
  });
  return node;
}

function field(label, name, spec = {}) {
  const wrapper = el('label', label);
  const input = el(spec.choices ? 'select' : 'input');
  input.required = spec.required ?? true;
  if (spec.markRequired && input.required) {
    const caption = el('span', label);
    const mark = el('span', ' *', 'required-mark');
    mark.setAttribute('aria-hidden', 'true');
    caption.append(mark);
    wrapper.replaceChildren(caption);
  }
  input.name = name;
  if (spec.choices) {
    input.append(new Option('Pilih', ''));
    for (const [id, text] of spec.choices) input.append(new Option(text, id));
  } else {
    input.type = spec.type || 'text';
    if (spec.type === 'number') {
      input.min = spec.min ?? 0;
      input.max = spec.max ?? 99999999;
      input.step = '1';
      input.inputMode = 'numeric';
    } else input.maxLength = spec.max ?? 120;
  }
  input.value = spec.value ?? '';
  wrapper.append(input);
  return wrapper;
}

async function rpc(action, input = {}, owner = session?.user.id) {
  if (!session || !owner || session.user.id !== owner) throw Object.assign(new Error('Masuk kembali untuk melanjutkan.'), { status: 401 });
  if (!navigator.onLine) throw new Error('Perangkat sedang offline.');
  const response = await fetch('/api/odometer', {
    method: 'POST', cache: 'no-store',
    signal: AbortSignal.timeout(['capture', 'readPhotos'].includes(action) ? 45_000 : 12_000),
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + session.access_token },
    body: JSON.stringify({ action, input })
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw Object.assign(new Error(result.error || 'Permintaan Odometer gagal.'), { status: response.status });
  return result;
}

async function mutate(action, input, message) {
  await rpc(action, input);
  await refresh();
  notice(message);
}

function imageBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result.split(',')[1]);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

async function syncUploads(queue, profile, owner, generation) {
  let count = 0;
  const blocked = new Set();
  const confirmedStart = profile.active?.start || Number.isInteger(profile.active?.finalStart) ? profile.active.id : null;
  for (const entry of queue) {
    if (generation !== authGeneration) break;
    if (entry.stage === 'start' && entry.failure && entry.tripId !== confirmedStart) blocked.add(entry.tripId);
    if (entry.failure || entry.awaitingReport || blocked.has(entry.tripId)) continue;
    try {
      const input = { tripId: entry.tripId, uploadId: entry.uploadId, stage: entry.stage, at: entry.at,
        vehicleId: entry.vehicleId, destination: entry.destination, pool: entry.pool, png: await imageBase64(entry.blob) };
      if (entry.contextBlob) input.contextPng = await imageBase64(entry.contextBlob);
      if (generation !== authGeneration) break;
      await rpc('capture', input, owner);
      await removeUpload(entry.uploadId);
      count++;
    } catch (error) {
      if ([400, 403, 404, 409, 413, 422].includes(error.status)) {
        await saveUpload({ ...entry, failure: error.message });
        if (entry.stage === 'start' && entry.tripId !== confirmedStart) blocked.add(entry.tripId);
        continue;
      }
      throw error;
    }
  }
  return count;
}

async function refresh() {
  if (loading) {
    refreshAgain = true;
    return;
  }
  loading = true;
  const generation = authGeneration;
  const owner = session?.user.id ?? (!navigator.onLine ? localStorage.getItem(offlineOwner) : null);
  try {
    if (!navigator.onLine) throw new Error('Perangkat sedang offline.');
    let latest = await rpc('state', {}, owner);
    if (generation !== authGeneration) return;
    online = true;
    const queue = await loadUploads(latest.actor.id);
    if (await syncUploads(queue, latest, owner, generation)) latest = await rpc('state', {}, owner);
    if (generation !== authGeneration) return;
    const remaining = await loadUploads(latest.actor.id);
    if (generation !== authGeneration) return;
    uploads = remaining;
    data = latest;
    retryCount = 0;
    clearTimeout(retryTimer);
    notice();
    if (latest.actor.id) {
      const { actor, vehicles, assignments, active, pendingTrip } = latest;
      await saveProfile({ actor: { ...actor, admin: false }, vehicles, assignments, active, pendingTrip, trips: [] });
      if (generation === authGeneration) localStorage.setItem(offlineOwner, owner);
    } else localStorage.removeItem(offlineOwner);
    if (generation === authGeneration) render();
  } catch (error) {
    if (generation !== authGeneration) return;
    online = false;
    if ([401, 403].includes(error.status)) {
      if (owner) await clearProfile(owner).catch(() => {});
      if (generation !== authGeneration) return;
      data = null;
      uploads = [];
      localStorage.removeItem(offlineOwner);
      renderLogin(owner ? error.message : '');
    } else {
      const local = owner ? await loadProfile(owner).catch(() => null) : null;
      const queued = await loadUploads(local?.actor.id).catch(() => []);
      if (generation !== authGeneration) return;
      data = local || null;
      uploads = queued;
      if (data) {
        mode = 'driver';
        render();
        notice('Koneksi belum tersedia. Foto disimpan di perangkat sampai berhasil dikirim.');
        if (session && navigator.onLine && uploads.some(item => !item.awaitingReport) && retryCount < 3) {
          clearTimeout(retryTimer);
          retryTimer = setTimeout(refresh, 750 * 2 ** retryCount++);
        }
      } else renderLogin(navigator.onLine ? error.message : 'Sambungkan perangkat ke internet untuk masuk.');
    }
  } finally {
    loading = false;
    screen.setAttribute('aria-busy', 'false');
    if (refreshAgain) {
      refreshAgain = false;
      setTimeout(refresh, 0);
    }
  }
}

function renderLogin(message) {
  $('refresh').hidden = true;
  $('logout').hidden = !session;
  $('change-password').hidden = !session;
  $('sap-auto-link').hidden = true;
  $('mode').hidden = true;
  delete document.body.dataset.odoView;
  $('page-heading').hidden = true;
  screen.classList.add('login-screen');
  $('connection').textContent = '';
  notice();
  const panel = card(null, el('h1', 'Masuk ke Odometer'),
    el('p', 'Gunakan akun SAP-AUTO yang didaftarkan untuk Odometer.', 'muted'));
  if (message) panel.append(el('p', message, 'warning'));
  if (supabase && navigator.onLine) {
    const email = field('Email', 'email', { type: 'email', max: 254 });
    email.querySelector('input').autocomplete = 'username';
    email.querySelector('input').placeholder = 'driver@perusahaan.co.id';
    const password = field('Kata sandi', 'password', { type: 'password', max: 200 });
    password.querySelector('input').autocomplete = 'current-password';
    panel.append(form('Masuk', async values => {
      const { error } = await supabase.auth.signInWithPassword(values);
      if (error) throw new Error('Email atau kata sandi tidak bisa diverifikasi.');
    }, email, password));
    const recoveryLink = el('a', 'Lupa kata sandi');
    recoveryLink.href = '/?auth=forgot';
    panel.append(recoveryLink);
  }
  screen.replaceChildren(panel);
}

function render() {
  if (!data) return;
  const { actor } = data;
  if (!actor.admin) mode = 'driver';
  else if (!actor.id) mode = 'admin';
  const pendingCount = uploads.filter(item => !item.awaitingReport).length;
  $('connection').textContent = online ? 'Terhubung' : pendingCount ? `Offline · ${pendingCount} antre` : 'Offline';
  $('refresh').hidden = false;
  $('logout').hidden = false;
  $('change-password').hidden = false;
  $('sap-auto-link').hidden = !actor.admin || mode === 'driver';
  $('connection').dataset.state = online ? 'online' : 'offline';
  $('page-title').textContent = mode === 'admin' ? 'Panel Odometer' : 'Perjalanan saya';
  document.body.dataset.odoView = mode;
  $('page-actor').textContent = mode === 'admin' ? (actor.name ? actor.name + ' · Pemantauan trip dan bukti odometer' : 'Admin Sarana BBM · Pemantauan trip dan bukti odometer') : '';
  $('page-heading').hidden = false;
  screen.classList.remove('login-screen');
  const nav = $('mode');
  const restoreTab = nav.contains(document.activeElement);
  nav.hidden = !(actor.id && actor.admin);
  nav.replaceChildren(...['driver', 'admin'].map(key => {
    const tab = button(key === 'driver' ? 'Perjalanan saya' : 'Panel admin', () => { mode = key; render(); }, 'mode-button');
    tab.setAttribute('aria-pressed', String(mode === key));
    return tab;
  }));
  if (restoreTab) nav.querySelector('[aria-pressed="true"]')?.focus();
  screen.replaceChildren(...(mode === 'admin' ? adminScreen() : driverScreen()));
}

function vehicleChoices(vehicles = data.vehicles) {
  return vehicles.map(vehicle => [vehicle.id, vehicle.plate]);
}

function isCurrentAssignment(item) {
  return item.status === 'APPROVED' && Date.parse(item.expiresAt) > Date.now();
}

function cancelAssignmentForm(item) {
  return form('Simpan pembatalan', async input => {
    const reason = input.reason.trim();
    if (!reason) throw new Error('Isi alasan pembatalan penugasan.');
    await mutate('cancelAssignment', { id: item.id, reason }, 'Penugasan dibatalkan.');
  }, field('Alasan pembatalan penugasan', 'reason', { max: 250 }));
}

function assignmentIdentity(item) {
  const plate = item.plate || data.vehicles.find(v => v.id === item.vehicleId)?.plate || item.vehicleId;
  const driver = item.driverName || data.drivers?.find(d => d.id === item.driverId)?.name || 'Pengemudi';
  const status = item.status === 'APPROVED' && !isCurrentAssignment(item) ? 'EXPIRED' : item.status;
  return { plate, driver, label: assignmentLabels[status] ?? status, tone: statusTone[status] };
}

function assignmentCard(item) {
  const { plate, label, tone } = assignmentIdentity(item);
  const node = el('article', undefined, 'item');
  const header = el('div', undefined, 'card-heading');
  header.append(el('h3', plate, 'plate'), badge(label, tone));
  node.append(header);
  if (item.status === 'CANCELLED') {
    node.append(el('p', item.cancelReason || 'Alasan tidak tercatat.'));
    if (item.cancelledAt) node.append(el('p', time(item.cancelledAt), 'muted'));
  } else {
    if (item.expiresAt) node.append(el('p', 'Berlaku sampai ' + time(item.expiresAt), 'muted'));
    if (item.note) node.append(el('p', item.note, 'muted'));
    if (online && (item.status === 'PENDING' || isCurrentAssignment(item))) {
      const details = el('details', undefined, 'details');
      details.append(el('summary', 'Batalkan penugasan'), cancelAssignmentForm(item));
      node.append(details);
    }
  }
  return node;
}

function driverProfile(assignments, vehicleId, active) {
  const actor = data.actor.name || 'Pengemudi';
  const initials = actor.trim().split(/\s+/).slice(0, 2).map(word => word[0]).join('').toUpperCase();
  const identity = el('div', undefined, 'driver-identity');
  const avatar = el('span', initials, 'driver-avatar');
  avatar.setAttribute('aria-hidden', 'true');
  const name = el('div');
  name.append(el('strong', actor), el('p', 'Pengemudi operasional'));
  identity.append(avatar, name, active?.status === 'WAITING' ? badge('Menunggu berangkat', 'pending')
    : active ? badge('Perjalanan aktif', 'positive')
    : assignments.length ? badge('Tugas aktif', 'positive') : badge('Tanpa tugas aktif'));

  const vehicle = el('div', undefined, 'driver-vehicle');
  const plate = el('strong', undefined, 'driver-plate');
  const expiresAt = el('time');
  const expiry = withIcon(el('span', undefined, 'driver-expiry'), 'clock');
  expiry.append(expiresAt);
  const vehicleDetail = el('div');
  const expiryDetail = el('div');
  vehicleDetail.append(el('span', 'Kendaraan ditugaskan', 'meta-label'), plate);
  expiryDetail.append(el('span', 'Berlaku hingga', 'meta-label'), expiry);
  vehicle.append(vehicleDetail, expiryDetail);

  const showVehicle = id => {
    const assignment = assignments.find(item => item.vehicleId === id);
    plate.textContent = assignment ? assignmentIdentity(assignment).plate
      : active?.plate || (assignments.length ? 'Pilih kendaraan' : '—');
    expiresAt.textContent = assignment ? time(assignment.expiresAt) : '—';
    if (assignment) expiresAt.dateTime = assignment.expiresAt;
    else expiresAt.removeAttribute('datetime');
  };
  showVehicle(vehicleId);

  const profile = card(null, identity, vehicle);
  profile.classList.add('driver-profile');
  return { profile, showVehicle };
}

function driverReading(stage, trip, upload, action, isCurrentStep) {
  const start = stage === 'start';
  const proof = trip?.[stage];
  const value = start ? trip?.finalStart : trip?.finalEnd;
  const done = Boolean(proof || upload || Number.isInteger(value));
  const section = el('div', undefined,
    'driver-reading' + (start ? '' : ' is-end') + (done ? ' is-done' : '') + (isCurrentStep ? ' is-active-step' : ''));
  const heading = el('div', undefined, 'card-heading');
  const title = el('h3', undefined, 'capture-step');
  const step = el('span', start ? '1' : '2', 'step-number');
  step.setAttribute('aria-hidden', 'true');
  title.append(step, start ? 'Odometer awal' : 'Odometer akhir');
  const status = upload?.failure ? ['Gagal dikirim', 'negative'] : upload?.awaitingReport ? ['Foto siap', 'positive']
    : upload ? ['Di antrean', 'info'] : proof ? ['Foto tersimpan', 'positive'] : ['Belum difoto', 'neutral'];
  heading.append(title, badge(...status));

  const readout = el('div', undefined, 'km-readout');
  const readoutLabel = el('span', 'Angka tervalidasi / status', 'meta-label');
  const display = Number.isInteger(value) ? km(value) : proof || upload ? 'Menunggu validasi admin' : start ? 'Belum difoto' : 'Belum ada bacaan';
  const kmNode = el('strong', display, 'km-display' + (Number.isInteger(value) ? ' has-value' : ''));
  readout.append(readoutLabel, kmNode);

  if (!isCurrentStep && !action.disabled) action.classList.add('secondary');
  section.append(heading, readout, withIcon(action, 'camera'));
  return section;
}

async function releaseReport(item) {
  const generation = authGeneration;
  await releaseUpload(item.uploadId, item.owner);
  const remaining = await loadUploads(item.owner);
  if (generation !== authGeneration) return;
  uploads = remaining;
  render();
  await refresh();
  if (generation !== authGeneration) return;
  const pending = uploads.find(entry => entry.uploadId === item.uploadId);
  notice(pending?.failure || (pending ? 'Laporan masuk antrean pengiriman.' : 'Laporan perjalanan dikirim ke admin.'), Boolean(pending?.failure));
}

function driverScreen() {
  const assignments = data.assignments.filter(isCurrentAssignment);
  const available = data.vehicles.filter(v => assignments.some(a => a.vehicleId === v.id));
  const pending = data.pendingTrip;
  const pendingStart = uploads.find(entry => entry.stage === 'start' && !entry.failure &&
    (pending ? entry.tripId === pending.id : !entry.pool));
  const active = data.active || (pendingStart && { id: pendingStart.tripId, vehicleId: pendingStart.vehicleId,
    plate: pendingStart.plate, destination: pendingStart.destination, startAt: pendingStart.at, notif: pending?.notif });
  const task = active || pending;
  const vehicleId = task?.vehicleId || (available.length === 1 ? available[0].id : '');
  const { profile, showVehicle } = driverProfile(assignments, vehicleId, task);
  const startUpload = uploads.find(item => item.tripId === active?.id && item.stage === 'start');
  const endUpload = uploads.find(item => item.tripId === active?.id && item.stage === 'end');

  const heading = el('div', undefined, 'section-heading card-heading');
  heading.append(sectionTitle('Catat perjalanan baru', 'route'), badge('Validasi admin', 'info'));
  const current = card(null, heading);
  current.classList.add('driver-trip');
  const startForm = form('Ambil foto awal', input => {
    if (pending) {
      openCapture({ tripId: pending.id, stage: 'start', pool: true, vehicleId: pending.vehicleId,
        plate: pending.plate, destination: pending.destination });
      return;
    }
    const destination = input.destination.trim();
    if (!destination) throw new Error('Isi tujuan atau lokasi perjalanan.');
    openCapture({ vehicleId: input.vehicleId, destination, tripId: crypto.randomUUID(), stage: 'start',
      plate: available.find(vehicle => vehicle.id === input.vehicleId)?.plate });
  });
  const startButton = startForm.lastElementChild;
  startButton.classList.add('step-cta');
  startButton.disabled = Boolean(active) || (!pending && !available.length);
  if (task) {
    const details = el('div', undefined, 'driver-destination');
    const destRow = el('div', undefined, 'card-heading');
    destRow.append(el('span', 'Tujuan / lokasi perjalanan', 'meta-label'),
      badge(active ? 'Dalam perjalanan' : 'Menunggu berangkat', active ? 'info' : 'pending'));
    details.append(destRow);
    if (task.destination) details.append(el('strong', task.destination));
    if (task.notif) details.append(el('p', 'Notifikasi ' + task.notif, 'muted mono-sub'));
    startForm.prepend(details);
  } else {
    const destination = field('Tujuan / lokasi perjalanan', 'destination', { markRequired: true });
    const destinationInput = destination.querySelector('input');
    destinationInput.placeholder = 'Masukkan tujuan perjalanan';
    destinationInput.disabled = !available.length;
    startForm.prepend(destination);
    if (available.length > 1) {
      const vehicle = field('Nomor polisi', 'vehicleId', { choices: vehicleChoices(available), markRequired: true });
      const select = vehicle.querySelector('select');
      select.addEventListener('change', () => showVehicle(select.value));
      startForm.prepend(vehicle);
    } else {
      const vehicle = el('input');
      vehicle.type = 'hidden';
      vehicle.name = 'vehicleId';
      vehicle.value = vehicleId;
      startForm.prepend(vehicle);
    }
  }

  const startReady = !startButton.disabled;
  const endButton = button('Ambil foto akhir', () => openCapture({ tripId: active.id, stage: 'end', pool: Boolean(active.notif), plate: active.plate }), 'step-cta end-capture');
  endButton.disabled = !(active?.start || Number.isInteger(active?.finalStart) || (startUpload && !startUpload.failure)) ||
    Boolean(endUpload);
  const endReady = !endButton.disabled;

  startForm.append(driverReading('start', active, startUpload, startButton, startReady));
  current.append(startForm);
  const connector = el('div', undefined, 'step-connector');
  connector.setAttribute('aria-hidden', 'true');
  current.append(connector);
  current.append(driverReading('end', active, endUpload, endButton, endReady));

  if (active && !active.start && !Number.isInteger(active.finalStart) && !startUpload) {
    current.append(el('p', 'Lanjutkan foto awal di perangkat yang memulai perjalanan.', 'muted'));
  } else if (!task && !available.length) {
    current.append(el('p', online ? 'Menunggu penugasan dari Admin Sarana BBM.'
      : 'Sambungkan perangkat untuk memuat penugasan.', 'muted'));
  }
  const estimate = el('div', undefined, 'distance-estimate');
  const distance = Number.isInteger(active?.distance) ? km(active.distance) : '— km';
  estimate.append(el('span', 'Estimasi jarak trip'), el('strong', distance));
  current.append(estimate);

  const showSubmitBar = !task?.notif || endUpload?.awaitingReport;
  const nodes = [profile, current];

  const queued = uploads.filter(item => !item.awaitingReport || item !== endUpload);
  if (queued.length) nodes.push(uploadCard(queued));

  const history = card('Riwayat trip terakhir Anda');
  history.classList.add('driver-history');
  if (!data.trips.length) history.append(el('p', online ? 'Belum ada perjalanan selesai.' : 'Riwayat tersedia saat terhubung.', 'muted'));
  for (const trip of data.trips) {
    const item = el('details', undefined, 'history-item');
    const row = el('summary', undefined, 'history-summary');
    const meta = el('div');
    meta.append(el('strong', [trip.plate, trip.destination].filter(Boolean).join(' · ')),
      el('p', [trip.notif && 'Notifikasi ' + trip.notif, time(trip.startAt)].filter(Boolean).join(' · '), 'muted'));
    row.append(meta, badge(labels[trip.status] || trip.status, statusTone[trip.status]));
    item.append(row, readings(trip));
    if (Number.isInteger(trip.distance)) item.append(el('p', 'Jarak tempuh ' + km(trip.distance), 'history-distance'));
    history.append(item);
  }
  nodes.push(history);

  if (data.assignments.length) {
    const assignment = el('details', undefined, 'card driver-assignments');
    assignment.open = !available.length && !active;
    assignment.append(el('summary', 'Penugasan kendaraan (' + data.assignments.length + ')'));
    const actions = el('div', undefined, 'stack');
    for (const item of data.assignments) actions.append(assignmentCard(item));
    assignment.append(actions);
    nodes.push(assignment);
  }

  if (showSubmitBar) {
    const stickyBar = el('div', undefined, 'driver-sticky-bar');
    const inner = el('div', undefined, 'driver-sticky-inner');
    const report = withIcon(button('Kirim laporan trip ke admin', () => releaseReport(endUpload), 'send-report'), 'send');
    report.disabled = !endUpload?.awaitingReport || (Boolean(startUpload?.failure) && !active?.start &&
      !Number.isInteger(active?.finalStart));
    inner.append(report);
    if (endUpload?.awaitingReport) inner.append(discardDraftButton(endUpload));
    stickyBar.append(inner);
    nodes.push(stickyBar);
  }

  return nodes;
}

function discardDraftButton(item) {
  return button('Hapus foto akhir', async () => {
    const ok = await confirmAction({
      title: 'Hapus foto akhir?',
      message: 'Foto akhir yang belum dikirim akan dihapus dari penyimpanan perangkat ini.',
      confirmLabel: 'Hapus foto'
    });
    if (!ok) return;
    await discardDraft(item.uploadId, item.owner);
    await refresh();
  }, 'secondary danger discard-draft');
}

function uploadCard(queued) {
  const queue = card('Antrean unggahan (' + queued.length + ')');
  queue.classList.add('upload-queue-card');
  for (const item of queued) {
    const row = el('div', undefined, 'upload-queue-item');
    const head = el('div', undefined, 'card-heading');
    head.append(el('strong', (item.stage === 'start' ? 'Foto awal' : 'Foto akhir') + ' · ' + item.plate),
      badge(item.failure ? 'Gagal dikirim' : item.awaitingReport ? 'Draf perangkat' : 'Di antrean',
        item.failure ? 'negative' : item.awaitingReport ? 'pending' : 'info'));
    row.append(head);
    if (item.awaitingReport) {
      row.append(el('p', 'Foto akhir ini tersimpan di perangkat untuk perjalanan sebelumnya.', 'muted'), discardDraftButton(item));
      queue.append(row);
      continue;
    }
    if (item.failure) {
      const actions = el('div', undefined, 'actions');
      actions.append(button('Coba lagi', async () => {
        await saveUpload({ ...item, failure: '' });
        await refresh();
      }, 'secondary'), button('Buang foto', async () => {
        if (item.stage === 'start' && uploads.some(u => u.tripId === item.tripId && u.stage === 'end')) {
          throw new Error('Hapus foto akhir terlebih dahulu.');
        }
        const ok = await confirmAction({
          title: 'Buang foto dari antrean?',
          message: 'Foto yang belum berhasil dikirim akan dihapus permanen dari perangkat ini.',
          confirmLabel: 'Buang foto'
        });
        if (ok) {
          await removeUpload(item.uploadId);
          await refresh();
        }
      }, 'secondary danger'));
      row.append(el('p', item.failure, 'muted'), actions);
    }
    queue.append(row);
  }
  if (queued.some(item => !item.awaitingReport)) queue.append(button('Kirim ulang antrean', refresh, 'secondary'));
  return queue;
}

async function showProof(container, tripId, stage, context) {
  const status = el('span', 'Memuat foto…', 'proof-status');
  status.setAttribute('role', 'status');
  container.replaceChildren(status);
  try {
    const { url } = await rpc('proof', { tripId, stage, context });
    if (!status.isConnected) return;
    const image = el('img');
    image.alt = (context ? 'Konteks panel' : 'Foto odometer') + (stage === 'start' ? ' awal' : ' akhir');
    image.referrerPolicy = 'no-referrer';
    image.hidden = true;
    image.addEventListener('load', () => {
      image.hidden = false;
      status.remove();
    }, { once: true });
    image.addEventListener('error', () => {
      status.textContent = 'Foto gagal dimuat. Buka kembali untuk mencoba lagi.';
      image.remove();
    }, { once: true });
    container.append(image);
    image.src = url;
  } catch (error) {
    status.textContent = error.message || 'Foto tidak dapat dibuka.';
  }
}

function proofControls(trip, stage, proof) {
  const controls = el('div', undefined, 'proof-controls');
  const inline = el('div', undefined, 'proof-inline');
  inline.id = 'proof-' + trip.id + '-' + stage;
  inline.hidden = true;
  const label = proof.hasContext ? 'Buka foto potongan' : 'Buka foto';
  const toggle = button(label, async () => {
    const open = inline.hidden;
    inline.hidden = !open;
    toggle.setAttribute('aria-expanded', String(open));
    toggle.textContent = open ? 'Sembunyikan foto' : label;
    if (open) await showProof(inline, trip.id, stage, false);
    else inline.replaceChildren();
  }, 'secondary');
  toggle.setAttribute('aria-controls', inline.id);
  toggle.setAttribute('aria-expanded', 'false');
  controls.append(toggle);
  if (proof.hasContext) {
    const contextButton = el('button', 'Buka konteks panel', 'secondary proof-context');
    contextButton.type = 'button';
    contextButton.setAttribute('aria-haspopup', 'dialog');
    contextButton.addEventListener('click', () => {
      $('proof-title').textContent = 'Konteks panel odometer ' + (stage === 'start' ? 'awal' : 'akhir') + ' · ' + trip.plate;
      proofDialog.showModal();
      void showProof(proofContent, trip.id, stage, true);
    });
    controls.append(contextButton);
  }
  controls.append(inline);
  return controls;
}

proofDialog.addEventListener('close', () => {
  if (!proofDialog.open) proofContent.replaceChildren();
});

function readings(trip, admin = false) {
  const container = el('div', undefined, 'readings');
  for (const [stage, label, value] of [['start', 'Odometer awal', trip.finalStart], ['end', 'Odometer akhir', trip.finalEnd]]) {
    const reading = el('div', undefined, 'reading');
    const proof = trip[stage];
    const display = proof && !Number.isInteger(value) ? 'Menunggu admin' : km(value);
    const heading = el('div', undefined, 'reading-heading');
    heading.append(el('span', label, 'meta-label'));
    reading.append(heading, el('strong', display, proof && !Number.isInteger(value) ? 'reading-pending' : ''));

    if (admin && proof) {
      const ai = proof.ai;
      if (ai?.status === 'RUNNING') reading.append(el('p', 'Foto sedang dibaca.', 'muted'));
      if (ai?.status === 'FAILED') reading.append(el('p', 'Foto belum terbaca. Periksa bukti atau coba lagi.', 'muted'));
      if (ai?.status === 'READY') {
        const reader = ai.read.reader?.startsWith('seven-segment-') ? 'LCD' : 'Gemini';
        heading.append(badge(Number.isInteger(ai.read.value) ? 'Usulan ' + reader + ' · ' + km(ai.read.value)
          : ai.read.raw ? 'Digit ' + reader + ' · ' + ai.read.raw : reader + ' perlu pemeriksaan foto.', 'info'));
        if (ai.read.reason) reading.append(el('p', ai.read.reason, 'muted'));
      }
      reading.append(proofControls(trip, stage, proof));
    }
    container.append(reading);
  }
  return container;
}

function tripDetails(trip) {
  const entry = el('div', undefined, 'trip-details');
  entry.append(readings(trip, true));
  if (trip.notif) return entry;
  const details = el('details', undefined, 'details');
  details.append(el('summary', 'ID perjalanan'), el('code', trip.id));
  if (trip.endAt) {
    const assessment = assessAiReadings(trip);
    if (assessment.warning) entry.append(withIcon(el('p', assessment.warning, 'warning'), 'warning'));
    entry.append(details);
    const photos = [trip.start, trip.end];
    if (data.aiAvailable && photos.every(Boolean) && photos.some(proof => !proof.ai || proof.ai.status === 'FAILED')) {
      const readLabel = data.lcdPilot ? 'Baca foto odometer' : 'Baca foto dengan Gemini';
      const aiButton = button(readLabel, async () => {
        aiButton.textContent = 'Foto sedang dibaca…';
        try {
          const result = await rpc('readPhotos', { tripId: trip.id });
          await refresh();
          notice(result.failed ? 'Sebagian foto belum terbaca. Periksa bukti atau coba lagi.'
            : result.ready ? 'Hasil pembacaan foto tersedia.' : 'Segarkan untuk melihat hasil pembacaan foto.');
        } finally { aiButton.textContent = readLabel; }
      }, 'secondary');
      entry.append(aiButton);
    }
    const review = el('details', undefined, 'details');
    const fields = el('div', undefined, 'fields');
    const readingSpec = value => ({ type: 'number', min: 0, max: 99999999, value });
    const suggestion = phase => assessment.canPrefill ? trip[phase].ai.read.value : undefined;
    for (const [phase, label, value] of [['start', 'Awal', trip.finalStart], ['end', 'Akhir', trip.finalEnd]]) {
      const inputField = field(label + ' (km)', phase, readingSpec(value ?? suggestion(phase)));
      const read = trip[phase]?.ai?.read;
      if (read?.reader?.startsWith('seven-segment-') && /^\d{1,8}$/.test(read.raw)) {
        const wrap = el('div', undefined, 'lcd-field-wrap');
        wrap.append(inputField, button('Salin digit LCD ' + label.toLowerCase(), () => {
          inputField.querySelector('input').value = String(Number(read.raw));
        }, 'secondary'));
        fields.append(wrap);
      } else fields.append(inputField);
    }
    review.append(el('summary', 'Isi atau koreksi bacaan'), form('Simpan hasil tinjauan',
      input => mutate('review', { tripId: trip.id, revision: trip.revision, start: Number(input.start),
        end: Number(input.end), reason: input.reason }, 'Hasil tinjauan disimpan.'),
      fields, field('Alasan', 'reason', { max: 250 })));
    entry.append(review);
  }
  if (!trip.endAt) entry.append(details);
  if (trip.status === 'ACTIVE') {
    const cancel = el('details', undefined, 'details');
    cancel.append(el('summary', 'Batalkan perjalanan aktif'), form('Batalkan perjalanan',
      input => mutate('cancel', { tripId: trip.id, revision: trip.revision, reason: input.reason }, 'Perjalanan dibatalkan.'),
      field('Alasan pembatalan', 'reason', { max: 250 })));
    entry.append(cancel);
  }
  return entry;
}

const tripColumns = ['Kendaraan', 'Bukti', 'Notifikasi', 'Pengemudi', 'Tujuan', 'Status',
  'Awal', 'Akhir', 'Jarak', 'Waktu (WITA)'];

function tripRows(trip) {
  const row = el('tr', undefined, 'trip-row');
  const vehicle = el('th');
  vehicle.scope = 'row';
  vehicle.append(el('span', trip.plate, 'plate trip-plate'));
  const evidence = el('td');
  const notification = el('td', trip.notif ? undefined : '—');
  if (trip.notif) {
    const link = el('a', trip.notif, 'mono-link');
    link.href = '/?aksi=proses&notif=' + encodeURIComponent(trip.notif);
    link.setAttribute('aria-label', 'Buka notifikasi ' + trip.notif + ' di IW29');
    notification.append(link);
  }
  const status = el('td');
  status.append(badge(labels[trip.status] || trip.status, statusTone[trip.status]));
  const timestamp = trip.startAt || trip.assignedAt;
  const timeCell = el('td');
  if (timestamp) {
    const stamp = el('time', clock.format(new Date(timestamp)));
    stamp.dateTime = timestamp;
    timeCell.append(stamp);
  } else timeCell.textContent = '—';
  row.append(vehicle, evidence, notification, el('td', trip.driverName), el('td', trip.destination), status,
    el('td', km(trip.finalStart), 'trip-number'), el('td', km(trip.finalEnd), 'trip-number'),
    el('td', km(trip.distance), 'trip-number'), timeCell);
  if (trip.notif && !trip.start && !trip.end) {
    evidence.textContent = '—';
    return [row];
  }
  const detail = el('tr', undefined, 'trip-detail-row');
  detail.id = 'trip-detail-' + trip.id;
  detail.hidden = !openTripDetails.has(trip.id);
  const cell = el('td');
  cell.colSpan = tripColumns.length;
  if (!detail.hidden) cell.append(tripDetails(trip));
  detail.append(cell);
  const label = trip.notif ? 'Lihat bukti' : 'Lihat detail';
  const control = button(detail.hidden ? label : 'Tutup detail', () => {
    detail.hidden = !detail.hidden;
    if (detail.hidden) {
      openTripDetails.delete(trip.id);
      cell.replaceChildren();
    } else {
      openTripDetails.add(trip.id);
      cell.append(tripDetails(trip));
    }
    control.textContent = detail.hidden ? label : 'Tutup detail';
    control.setAttribute('aria-expanded', String(!detail.hidden));
  }, 'secondary trip-detail-toggle');
  control.setAttribute('aria-expanded', String(!detail.hidden));
  control.setAttribute('aria-controls', detail.id);
  evidence.append(control);
  return [row, detail];
}

function adminKpiStrip(items, onSelectFilter) {
  const counts = { REVIEW: 0, ACTIVE: 0, WAITING: 0, VERIFIED: 0 };
  for (const item of items) {
    if (Object.hasOwn(counts, item.status)) counts[item.status]++;
  }
  const defs = [
    { key: 'REVIEW', label: 'Perlu ditinjau', tone: 'pending', symbol: 'warning' },
    { key: 'ACTIVE', label: 'Dalam perjalanan', tone: 'info', symbol: 'car' },
    { key: 'WAITING', label: 'Menunggu berangkat', tone: 'neutral', symbol: 'clock' },
    { key: 'VERIFIED', label: 'Tervalidasi', tone: 'positive', symbol: 'check' }
  ];
  const grid = el('div', undefined, 'admin-kpi-grid');
  grid.setAttribute('role', 'group');
  grid.setAttribute('aria-label', 'Ringkasan status trip');
  for (const def of defs) {
    const tile = el('button', undefined, 'admin-kpi-card tone-' + def.tone);
    tile.type = 'button';
    tile.dataset.kpiStatus = def.key;
    tile.setAttribute('aria-pressed', String(reviewFilter === def.key));
    const head = el('div', undefined, 'admin-kpi-head');
    const iconBox = el('span', undefined, 'admin-kpi-icon');
    iconBox.append(icon(def.symbol));
    head.append(el('span', def.label, 'admin-kpi-label'), iconBox);
    tile.append(head, el('strong', kilometers.format(counts[def.key]), 'admin-kpi-value'));
    tile.addEventListener('click', () => {
      reviewFilter = reviewFilter === def.key ? 'all' : def.key;
      onSelectFilter();
    });
    grid.append(tile);
  }
  return grid;
}

function reviewPanel(items) {
  const heading = el('div', undefined, 'review-heading');
  const title = el('div', undefined, 'review-title');
  title.append(sectionTitle('Dashboard trip', 'inspect'));
  const search = el('input');
  search.type = 'search';
  search.className = 'review-search';
  search.value = reviewQuery;
  search.placeholder = 'Nomor notifikasi, driver, atau plat';
  search.setAttribute('aria-label', 'Cari trip');
  const filters = el('div', undefined, 'review-filters');
  filters.setAttribute('role', 'group');
  filters.setAttribute('aria-label', 'Filter status perjalanan terbaru');
  const region = el('div', undefined, 'table-region trip-table-region');
  region.tabIndex = 0;
  region.setAttribute('role', 'region');
  region.setAttribute('aria-label', 'Tabel dashboard trip');
  const table = el('table', undefined, 'trip-table');
  const head = table.createTHead().insertRow();
  for (const label of tripColumns) {
    const column = el('th', label);
    column.scope = 'col';
    head.append(column);
  }
  const list = table.createTBody();
  region.append(table);
  const hint = el('p', 'Geser tabel untuk melihat kolom lain.', 'table-hint muted');
  const empty = el('p', undefined, 'review-empty muted');
  empty.setAttribute('role', 'status');
  const priority = { REVIEW: 0, ACTIVE: 1, WAITING: 2, VERIFIED: 3, CANCELLED: 4 };
  const sorted = [...items].sort((a, b) => (priority[a.status] ?? 4) - (priority[b.status] ?? 4));
  const controls = [['all', 'Semua'], ['REVIEW', 'Selesai · Perlu ditinjau'], ['ACTIVE', 'Dalam perjalanan'],
    ['WAITING', 'Menunggu berangkat'], ['VERIFIED', 'Selesai · Tervalidasi']];
  let kpiStrip;
  const update = () => {
    for (const control of filters.children) {
      control.setAttribute('aria-pressed', String(reviewFilter === control.dataset.status));
    }
    if (kpiStrip) {
      for (const tile of kpiStrip.children) {
        tile.setAttribute('aria-pressed', String(reviewFilter === tile.dataset.kpiStatus));
      }
    }
    const query = search.value.trim().toLocaleLowerCase();
    const matching = sorted.filter(trip => (reviewFilter === 'all' || reviewFilter === trip.status) &&
      [trip.notif, trip.driverName, trip.plate].some(value => value?.toLocaleLowerCase().includes(query)));
    hint.hidden = region.hidden = !matching.length;
    empty.hidden = Boolean(matching.length);
    empty.textContent = sorted.length ? 'Tidak ada trip yang cocok.' : 'Belum ada trip.';
    list.replaceChildren(...matching.flatMap(tripRows));
  };
  kpiStrip = adminKpiStrip(items, update);
  for (const [status, label] of controls) {
    const control = el('button', label, 'review-filter');
    control.type = 'button';
    control.dataset.status = status;
    control.addEventListener('click', () => {
      reviewFilter = status;
      update();
    });
    filters.append(control);
  }
  update();
  search.addEventListener('input', () => {
    reviewQuery = search.value;
    update();
  });
  const topRow = el('div', undefined, 'review-top-row');
  topRow.append(title, search);
  heading.append(topRow, filters);
  const panel = card(null, heading, hint, region, empty);
  panel.classList.add('review-panel');
  return [kpiStrip, panel];
}

function adminScreen() {
  return reviewPanel(data.adminTrips);
}

function openCapture(input) {
  capture = { ...input, owner: data.actor.id, uploadId: crypto.randomUUID() };
  photo = null;
  $('camera').value = '';
  $('crop-panel').hidden = true;
  $('capture-error').hidden = true;
  $('capture-submit').disabled = true;
  $('capture-title').textContent = input.stage === 'start' ? 'Foto odometer awal' : 'Foto odometer akhir';
  dialog.showModal();
}

const preview = $('preview');
const cropControls = Array.from($('crop-controls').querySelectorAll('[data-edge]'));
const minimumCrop = 0.04;
const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

function cropPoint(event) {
  const rect = preview.getBoundingClientRect();
  return {
    x: clamp((event.clientX - rect.left) / rect.width, 0, 1),
    y: clamp((event.clientY - rect.top) / rect.height, 0, 1)
  };
}

function drawSelection(frame) {
  const ctx = preview.getContext('2d');
  const { width, height } = preview;
  const x = frame.left * width, y = frame.top * height, right = frame.right * width, bottom = frame.bottom * height;
  ctx.drawImage(photo.image, 0, 0, width, height);
  if (!isCropped(frame)) return;
  ctx.fillStyle = 'rgba(29, 45, 62, .58)';
  ctx.fillRect(0, 0, width, y);
  ctx.fillRect(0, bottom, width, height - bottom);
  ctx.fillRect(0, y, x, bottom - y);
  ctx.fillRect(right, y, width - right, bottom - y);
  const lw = Math.max(2, Math.min(width, height) / 140);
  ctx.strokeStyle = '#6ec3ff';
  ctx.lineWidth = lw;
  ctx.strokeRect(x, y, right - x, bottom - y);
  // Crisp corner brackets
  const corner = Math.max(10, Math.min(right - x, bottom - y) * 0.2);
  ctx.strokeStyle = '#ffffff';
  ctx.lineWidth = lw * 1.6;
  ctx.beginPath();
  ctx.moveTo(x, y + corner); ctx.lineTo(x, y); ctx.lineTo(x + corner, y);
  ctx.moveTo(right - corner, y); ctx.lineTo(right, y); ctx.lineTo(right, y + corner);
  ctx.moveTo(x, bottom - corner); ctx.lineTo(x, bottom); ctx.lineTo(x + corner, bottom);
  ctx.moveTo(right - corner, bottom); ctx.lineTo(right, bottom); ctx.lineTo(right, bottom - corner);
  ctx.stroke();
}

function selectCrop(frame) {
  selection = frame;
  for (const input of cropControls) input.value = Math.round(selection[input.dataset.edge] * 100);
  drawSelection(selection);
  $('crop-reset').disabled = !isCropped(selection);
  $('crop-status').textContent = isCropped(selection) ? 'Area potong dipilih' : 'Seluruh foto dipilih';
}

function dragFrame(event) {
  const point = cropPoint(event);
  return { left: Math.min(drag.x, point.x), top: Math.min(drag.y, point.y),
    right: Math.max(drag.x, point.x), bottom: Math.max(drag.y, point.y) };
}

preview.addEventListener('pointerdown', event => {
  if (!photo || savingPhoto || drag || event.button !== 0) return;
  drag = { ...cropPoint(event), id: event.pointerId };
  preview.setPointerCapture(event.pointerId);
});
preview.addEventListener('pointermove', event => {
  if (drag?.id === event.pointerId) drawSelection(dragFrame(event));
});
preview.addEventListener('pointerup', event => {
  if (drag?.id !== event.pointerId) return;
  const frame = dragFrame(event);
  drag = null;
  selectCrop(frame.right - frame.left >= minimumCrop && frame.bottom - frame.top >= minimumCrop ? frame : selection);
});
preview.addEventListener('lostpointercapture', () => {
  if (!drag) return;
  drag = null;
  if (photo) drawSelection(selection);
});
const oppositeEdges = { left: 'right', top: 'bottom', right: 'left', bottom: 'top' };
for (const input of cropControls) {
  input.addEventListener('input', () => {
    if (!photo || savingPhoto) return;
    const edge = input.dataset.edge;
    const opposite = selection[oppositeEdges[edge]];
    const value = Number(input.value) / 100;
    const limited = edge === 'left' || edge === 'top' ?
      clamp(value, 0, opposite - minimumCrop) : clamp(value, opposite + minimumCrop, 1);
    selectCrop({ ...selection, [edge]: limited });
  });
}
$('crop-reset').onclick = () => { if (photo && !savingPhoto) selectCrop(fullFrame); };

$('camera').addEventListener('change', async event => {
  const file = event.target.files[0];
  const forCapture = capture;
  if (!file || !forCapture) return;
  const at = new Date().toISOString();
  $('capture-submit').disabled = true;
  $('capture-error').hidden = true;
  $('crop-panel').hidden = true;
  photo?.close();
  photo = null;
  try {
    const decoded = await decodePhoto(file);
    if (capture !== forCapture || event.target.files[0] !== file) { decoded.close(); return; }
    photo = { ...decoded, at };
    const scale = Math.min(1, 900 / Math.max(photo.width, photo.height));
    preview.width = Math.max(1, Math.round(scale * photo.width));
    preview.height = Math.max(1, Math.round(scale * photo.height));
    $('crop-controls').open = false;
    $('crop-panel').hidden = false;
    selectCrop(fullFrame);
    $('capture-submit').disabled = false;
  } catch {
    if (capture !== forCapture || event.target.files[0] !== file) return;
    $('capture-error').textContent = 'Foto tidak bisa dibaca atau terlalu besar. Ambil ulang.';
    $('capture-error').hidden = false;
  }
});
$('capture-close').onclick = () => dialog.close();
dialog.addEventListener('cancel', event => { if (savingPhoto) event.preventDefault(); });
dialog.addEventListener('close', () => {
  capture = null;
  photo?.close();
  photo = null;
  drag = null;
  preview.width = 1;
  preview.height = 1;
});
$('capture-form').addEventListener('submit', async event => {
  event.preventDefault();
  if (!photo || !capture || savingPhoto) return;
  const generation = authGeneration;
  const request = capture;
  savingPhoto = true;
  $('capture-error').hidden = true;
  $('capture-submit').disabled = true;
  $('capture-close').disabled = true;
  $('camera').disabled = true;
  try {
    const pngs = await preparePhoto(photo, selection);
    await saveUpload({ ...request, ...pngs, at: photo.at, awaitingReport: request.stage === 'end' && !request.pool });
  } catch (error) {
    $('capture-error').textContent = error.message || 'Foto belum tersimpan. Periksa penyimpanan perangkat.';
    $('capture-error').hidden = false;
    return;
  } finally {
    savingPhoto = false;
    $('capture-submit').disabled = false;
    $('capture-close').disabled = false;
    $('camera').disabled = false;
  }
  dialog.close();
  try {
    const remaining = await loadUploads(request.owner);
    if (generation !== authGeneration) return;
    uploads = remaining;
    render();
    if (request.stage === 'end' && !request.pool) {
      notice('Foto akhir tersimpan di perangkat. Kirim laporan untuk meneruskan ke admin.');
    } else {
      if (online) await refresh();
      if (uploads.some(item => item.uploadId === request.uploadId)) {
        notice('Foto disimpan di perangkat dan menunggu pengiriman.');
      }
    }
  } catch {
    notice('Foto tersimpan di perangkat. Gunakan Segarkan untuk mencoba pengiriman.', true);
  }
});
$('refresh').onclick = () => perform($('refresh'), refresh);
$('logout').onclick = () => {
  closeMenu();
  perform($('logout'), async () => {
    const owner = session?.user.id ?? localStorage.getItem(offlineOwner);
    if (session) {
      const { error } = await supabase.auth.signOut({ scope: 'local' });
      if (error) throw new Error('Sesi belum bisa ditutup. Sambungkan perangkat ke internet dan coba lagi.');
    }
    if (session || data) updateAuth('SIGNED_OUT', null);
    if (owner) await clearProfile(owner).catch(() => {});
  });
};
window.addEventListener('online', () => {
  retryCount = 0;
  clearTimeout(retryTimer);
  retryTimer = setTimeout(async () => {
    if (supabase && !session) {
      const { data: auth } = await supabase.auth.getSession();
      if (auth?.session) updateAuth('SIGNED_IN', auth.session);
    }
    await refresh();
  }, 350);
});
window.addEventListener('offline', () => {
  clearTimeout(retryTimer);
  refresh();
});
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && data && !dialog.open && !proofDialog.open && !confirmDialog?.open && !screen.contains(document.activeElement)) refresh();
});
window.addEventListener('beforeinstallprompt', event => {
  event.preventDefault();
  installPrompt = event;
  $('install').hidden = false;
});
$('install').onclick = () => {
  closeMenu();
  perform($('install'), async () => {
    if (!installPrompt) return;
    await installPrompt.prompt();
    installPrompt = null;
    $('install').hidden = true;
  });
};
window.addEventListener('appinstalled', () => { $('install').hidden = true; });

function updateAuth(event, next) {
  const owner = next?.user.id;
  const previous = session?.user.id ?? localStorage.getItem(offlineOwner);
  session = next;
  const changed = event === 'SIGNED_OUT' || (owner && previous !== owner);
  if (changed) {
    authGeneration++;
    clearTimeout(retryTimer);
    retryCount = 0;
    localStorage.removeItem(offlineOwner);
    data = null;
    uploads = [];
    online = false;
    mode = 'driver';
    reviewFilter = 'all';
    reviewQuery = '';
    openTripDetails.clear();
    if (proofDialog.open) proofDialog.close();
    if (dialog.open && !savingPhoto) dialog.close();
    if (confirmDialog?.open) confirmDialog.close();
    if (next) screen.replaceChildren(card(null, el('p', 'Memeriksa akses Odometer…')));
    else renderLogin('');
    if (previous) clearProfile(previous).catch(() => {});
  }
  if ((changed && next) || event === 'INITIAL_SESSION' || (event === 'SIGNED_IN' && !data)) setTimeout(refresh, 0);
}

if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  navigator.serviceWorker.register('/odometer/sw.js').catch(error => {
    console.warn('Odometer offline tidak tersedia.', error.name);
  });
}
if (supabase) supabase.auth.onAuthStateChange(updateAuth);
else {
  renderLogin('Konfigurasi Supabase belum tersedia.');
  screen.setAttribute('aria-busy', 'false');
}
