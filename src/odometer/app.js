import { loadProfile, saveProfile, clearProfile, saveUpload, removeUpload, loadUploads } from './store.js';
import { decodePhoto, fullFrame, isCropped, preparePhoto } from './photo.js';
import { assessAiReadings } from './review.js';
import { supabase } from '../supabase.js';
import './styles.css';

const $ = id => document.getElementById(id);
const screen = $('screen');
const dialog = $('capture');
const kilometers = new Intl.NumberFormat('id-ID');
const clock = new Intl.DateTimeFormat('id-ID', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Makassar' });
const labels = { ACTIVE: 'Dalam perjalanan',
  REVIEW: 'Perlu ditinjau', VERIFIED: 'Tervalidasi', CANCELLED: 'Dibatalkan' };
const assignmentLabels = { PENDING: 'Menunggu persetujuan', APPROVED: 'Disetujui', REJECTED: 'Ditolak', CANCELLED: 'Dibatalkan', EXPIRED: 'Kedaluwarsa' };
const statusTone = { ACTIVE: 'info', REVIEW: 'pending', VERIFIED: 'positive', APPROVED: 'positive',
  PENDING: 'pending', REJECTED: 'negative' };
let data, uploads = [], online = false, loading = false, mode = 'driver', photo, capture;
let selection = fullFrame, drag, savingPhoto = false;
const offlineOwner = 'sap-auto-web-odometer-owner';
let session, authGeneration = 0, refreshAgain = false, installPrompt;
let retryTimer, retryCount = 0;

function el(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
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

async function syncUploads(queue, owner, generation) {
  let count = 0;
  for (const entry of queue) {
    if (entry.failure || generation !== authGeneration) break;
    try {
      const input = { tripId: entry.tripId, uploadId: entry.uploadId, stage: entry.stage, at: entry.at,
        vehicleId: entry.vehicleId, destination: entry.destination, png: await imageBase64(entry.blob) };
      if (entry.contextBlob) input.contextPng = await imageBase64(entry.contextBlob);
      if (generation !== authGeneration) break;
      await rpc('capture', input, owner);
      await removeUpload(entry.uploadId);
      count++;
    } catch (error) {
      if ([400, 403, 404, 409, 413, 422].includes(error.status)) {
        await saveUpload({ ...entry, failure: error.message });
        break;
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
    if (await syncUploads(queue, owner, generation)) latest = await rpc('state', {}, owner);
    if (generation !== authGeneration) return;
    const remaining = await loadUploads(latest.actor.id);
    if (generation !== authGeneration) return;
    uploads = remaining;
    data = latest;
    retryCount = 0;
    clearTimeout(retryTimer);
    notice();
    if (latest.actor.id) {
      const { actor, vehicles, assignments, active } = latest;
      await saveProfile({ actor: { ...actor, admin: false }, vehicles, assignments, active, trips: [] });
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
        if (session && navigator.onLine && uploads.length && retryCount < 3) {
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
  $('mode').hidden = true;
  $('page-heading').hidden = true;
  screen.classList.add('login-screen');
  $('connection').textContent = '';
  notice();
  const panel = card(null, el('h1', 'Masuk ke Odometer'),
    el('p', 'Gunakan akun SAP-AUTO yang didaftarkan untuk Odometer.', 'muted'));
  if (message) panel.append(el('p', message, 'muted'));
  if (supabase && navigator.onLine) {
    const email = field('Email', 'email', { type: 'email', max: 254 });
    email.querySelector('input').autocomplete = 'username';
    const password = field('Kata sandi', 'password', { type: 'password', max: 200 });
    password.querySelector('input').autocomplete = 'current-password';
    panel.append(form('Masuk', async values => {
      const { error } = await supabase.auth.signInWithPassword(values);
      if (error) throw new Error('Email atau kata sandi tidak bisa diverifikasi.');
    }, email, password));
  }
  screen.replaceChildren(panel);
}

function render() {
  if (!data) return;
  const { actor } = data;
  if (!actor.admin) mode = 'driver';
  else if (!actor.id) mode = 'admin';
  $('connection').textContent = online ? 'Terhubung' : 'Offline';
  $('refresh').hidden = false;
  $('logout').hidden = false;
  $('connection').dataset.state = online ? 'online' : 'offline';
  $('page-title').textContent = mode === 'admin' ? 'Panel Odometer' : 'Perjalanan saya';
  $('page-actor').textContent = actor.name || (mode === 'admin' ? 'Admin' : 'Pengemudi');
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
  header.append(el('h3', plate), badge(label, tone));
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

function driverScreen() {
  const allowed = new Set(data.assignments.filter(isCurrentAssignment).map(a => a.vehicleId));
  const available = data.vehicles.filter(v => allowed.has(v.id));
  const pendingStart = uploads.find(entry => entry.stage === 'start');
  const pendingTrip = pendingStart && { id: pendingStart.tripId, plate: pendingStart.plate,
    destination: pendingStart.destination, startAt: pendingStart.at };
  const active = pendingTrip?.id === data.active?.id ? pendingTrip : data.active || pendingTrip;
  const current = active ? activeCard(active) : available.length ?
    card('Mulai perjalanan', form('Foto odometer awal',
      input => openCapture({ ...input, tripId: crypto.randomUUID(), stage: 'start',
        plate: data.vehicles.find(v => v.id === input.vehicleId)?.plate }),
      field('Nomor polisi', 'vehicleId', { choices: vehicleChoices(available), value: available.length === 1 ? available[0].id : '' }),
      field('Tujuan', 'destination'))) :
    card('Mulai perjalanan', el('p', online ? 'Pilih kendaraan di bawah untuk mengajukan penugasan.' : 'Sambungkan perangkat untuk mengajukan kendaraan.', 'muted'));
  const assignment = card('Penugasan kendaraan');
  if (online) assignment.append(form('Ajukan kendaraan',
    input => mutate('requestVehicle', { ...input, id: crypto.randomUUID() }, 'Pengajuan dikirim ke admin.'),
    field('Kendaraan aktif', 'vehicleId', { choices: vehicleChoices() })));
  for (const item of data.assignments) assignment.append(assignmentCard(item));
  const history = card('Riwayat perjalanan');
  if (!data.trips.length) history.append(el('p', online ? 'Belum ada perjalanan selesai.' : 'Riwayat tersedia saat terhubung.', 'muted'));
  for (const trip of data.trips) history.append(tripCard(trip, false));
  return [...(uploads.length ? [uploadCard()] : []), current, assignment, history];
}

function activeCard(trip) {
  const endQueued = uploads.some(entry => entry.tripId === trip.id && entry.stage === 'end');
  const result = card('Perjalanan aktif', badge(trip.plate, 'info'), el('h3', trip.destination),
    el('p', time(trip.startAt), 'muted'), readings(trip));
  if (endQueued) result.append(el('p', 'Foto akhir menunggu pengiriman.', 'muted'));
  else if (!trip.start && !uploads.some(entry => entry.tripId === trip.id && entry.stage === 'start')) {
    result.append(el('p', 'Foto awal belum selesai dikirim. Buka perangkat yang mengambil foto untuk melanjutkan.', 'muted'));
  }
  else result.append(button('Foto odometer akhir', () => openCapture({ tripId: trip.id, stage: 'end', plate: trip.plate })));
  return result;
}

function uploadCard() {
  const queue = card('Antrean unggahan');
  for (const item of uploads) {
    const heading = el('p', (item.stage === 'start' ? 'Foto awal' : 'Foto akhir') + ' · ' + item.plate);
    queue.append(heading);
    if (!item.failure) continue;
    const actions = el('div', undefined, 'actions');
    actions.append(button('Coba lagi', async () => {
      await saveUpload({ ...item, failure: '' });
      await refresh();
    }, 'secondary'), button('Buang foto', async () => {
      if (item.stage === 'start' && uploads.some(u => u.tripId === item.tripId && u.stage === 'end')) {
        throw new Error('Buang foto akhir dari antrean terlebih dahulu.');
      }
      if (window.confirm('Hapus foto yang belum berhasil dikirim dari perangkat ini?')) {
        await removeUpload(item.uploadId);
        await refresh();
      }
    }, 'secondary danger'));
    queue.append(el('p', item.failure, 'muted'), actions);
  }
  queue.append(button('Kirim ulang', refresh, 'secondary'));
  return queue;
}

async function openProof(tripId, stage, context) {
  const tab = window.open('about:blank', '_blank');
  if (!tab) throw new Error('Izinkan tab baru untuk membuka foto.');
  tab.opener = null;
  try {
    const { url } = await rpc('proof', { tripId, stage, context });
    tab.location.replace(url);
  } catch (error) {
    tab.close();
    throw error;
  }
}

function readings(trip, admin = false) {
  const container = el('div', undefined, 'readings');
  for (const [stage, label, value] of [['start', 'Odometer awal', trip.finalStart], ['end', 'Odometer akhir', trip.finalEnd]]) {
    const reading = el('div', undefined, 'reading');
    const proof = trip[stage];
    const display = proof && !Number.isInteger(value) ? 'Menunggu admin' : km(value);
    reading.append(el('span', label), el('strong', display));
    if (admin && proof) {
      const ai = proof.ai;
      if (ai?.status === 'RUNNING') reading.append(el('p', 'Foto sedang dibaca.', 'muted'));
      if (ai?.status === 'FAILED') reading.append(el('p', 'Foto belum terbaca. Periksa bukti atau coba lagi.', 'muted'));
      if (ai?.status === 'READY') {
        const reader = ai.read.reader?.startsWith('seven-segment-') ? 'LCD' : 'Gemini';
        reading.append(el('p', Number.isInteger(ai.read.value) ? 'Usulan ' + reader + ' · ' + km(ai.read.value)
          : ai.read.raw ? 'Digit ' + reader + ' · ' + ai.read.raw : reader + ' perlu pemeriksaan foto.'));
        if (ai.read.reason) reading.append(el('p', ai.read.reason, 'muted'));
      }
      const links = el('div', undefined, 'actions');
      links.append(button(proof.hasContext ? 'Buka foto potongan' : 'Buka foto', () => openProof(trip.id, stage, false), 'secondary'));
      if (proof.hasContext) links.append(button('Buka konteks panel', () => openProof(trip.id, stage, true), 'secondary'));
      reading.append(links);
    }
    container.append(reading);
  }
  return container;
}

function tripCard(trip, admin) {
  const entry = el('article', undefined, 'item');
  const header = el('div', undefined, 'card-heading');
  header.append(el('h3', trip.plate + ' · ' + trip.destination), badge(labels[trip.status], statusTone[trip.status]));
  entry.append(header, el('p', [admin ? trip.driverName : '', time(trip.startAt)].filter(Boolean).join(' · '), 'muted'),
    readings(trip, admin));
  if (Number.isInteger(trip.distance)) entry.append(el('strong', 'Jarak ' + km(trip.distance)));
  const details = el('details', undefined, 'details');
  details.append(el('summary', 'ID perjalanan'), el('code', trip.id));
  entry.append(details);
  if (admin && trip.endAt) {
    const assessment = assessAiReadings(trip);
    if (assessment.warning) entry.append(el('p', assessment.warning, 'warning'));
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
        const wrap = el('div');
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
  if (admin && trip.status === 'ACTIVE') {
    const cancel = el('details', undefined, 'details');
    cancel.append(el('summary', 'Batalkan perjalanan aktif'), form('Batalkan perjalanan',
      input => mutate('cancel', { tripId: trip.id, revision: trip.revision, reason: input.reason }, 'Perjalanan dibatalkan.'),
      field('Alasan pembatalan', 'reason', { max: 250 })));
    entry.append(cancel);
  }
  return entry;
}

function adminAssignmentsTable(items, isRequest, duration) {
  const title = isRequest ? 'Pengajuan kendaraan' : 'Penugasan aktif dan dibatalkan';
  const panel = card(title);
  panel.classList.add('registry');
  if (!items.length) {
    panel.append(el('p', isRequest ? 'Tidak ada pengajuan baru.' : 'Belum ada penugasan aktif atau dibatalkan.', 'muted empty'));
    return panel;
  }

  const table = el('table', undefined, 'assignment-table');
  table.append(el('caption', title, 'sr-only'));
  const heading = table.createTHead().insertRow();
  for (const text of ['Pengemudi', 'Nomor polisi', 'Status', 'Masa berlaku / keterangan', 'Aksi']) {
    const cell = el('th', text);
    cell.scope = 'col';
    heading.append(cell);
  }

  const body = table.createTBody();
  for (const item of items) {
    const { plate, driver, label, tone } = assignmentIdentity(item);
    const row = body.insertRow();
    const name = el('th', driver);
    name.scope = 'row';
    row.append(name);
    row.insertCell().append(el('span', plate, 'plate'));
    row.insertCell().append(badge(label, tone));
    const context = row.insertCell();
    if (item.status === 'CANCELLED') {
      context.append(el('p', item.cancelReason || 'Alasan tidak tercatat.'));
      if (item.cancelledAt) context.append(el('small', time(item.cancelledAt), 'muted'));
    } else {
      context.append(el('p', time(item.expiresAt) || '—'));
      if (item.note) context.append(el('small', item.note, 'muted'));
    }
    const action = row.insertCell();
    if (isRequest || (online && isCurrentAssignment(item))) {
      const detailRow = body.insertRow();
      detailRow.className = 'assignment-action-row';
      detailRow.id = 'assignment-' + item.id;
      detailRow.hidden = true;
      const detailCell = detailRow.insertCell();
      detailCell.colSpan = 5;
      const caption = isRequest ? 'Tinjau pengajuan' : 'Batalkan penugasan';
      const disclosure = button(caption, () => {
        detailRow.hidden = !detailRow.hidden;
        disclosure.setAttribute('aria-expanded', String(!detailRow.hidden));
      }, 'secondary');
      disclosure.setAttribute('aria-expanded', 'false');
      disclosure.setAttribute('aria-controls', detailRow.id);
      disclosure.setAttribute('aria-label', caption + ' · ' + driver + ' · ' + plate);
      action.append(disclosure);
      const actionForm = isRequest ? form('Simpan keputusan',
        input => mutate('decideAssignment', { ...input, id: item.id, hours: Number(input.hours) }, 'Keputusan disimpan.'),
        field('Keputusan', 'decision', { choices: [['APPROVED', 'Setujui'], ['REJECTED', 'Tolak']] }),
        duration(), field('Catatan', 'note', { required: false, max: 200 })) : cancelAssignmentForm(item);
      detailCell.append(actionForm);
    } else action.textContent = '—';
  }

  const region = el('div', undefined, 'table-region');
  region.setAttribute('role', 'region');
  region.setAttribute('aria-label', title);
  region.tabIndex = 0;
  region.append(table);
  panel.append(el('p', 'Geser tabel untuk melihat kolom dan aksi lainnya.', 'table-hint muted'), region);
  return panel;
}

function adminScreen() {
  const duration = () => field('Masa berlaku (jam)', 'hours', { type: 'number', min: 1, max: 168, value: 12 });
  const assignment = card('Tugaskan kendaraan', form('Simpan penugasan',
    input => mutate('assignVehicle', { ...input, id: crypto.randomUUID(), hours: Number(input.hours) }, 'Penugasan disimpan.'),
    field('Pengemudi', 'driverId', { choices: data.drivers.map(d => [d.id, d.name]) }),
    field('Nomor polisi', 'vehicleId', { choices: vehicleChoices() }), duration()));
  assignment.classList.add('assignment-create');
  const requests = adminAssignmentsTable(data.requests, true, duration);
  const assignments = adminAssignmentsTable(data.adminAssignments || [], false, duration);
  const trips = card('Tinjau perjalanan');
  if (!data.aiAvailable) trips.append(el('p', 'Pembacaan foto belum diaktifkan. Tinjauan manual tersedia.', 'muted'));
  const priority = { REVIEW: 0, ACTIVE: 1, VERIFIED: 2 };
  const sorted = [...data.adminTrips].sort((a, b) => priority[a.status] - priority[b.status]);
  if (!sorted.length) trips.append(el('p', 'Belum ada foto perjalanan.', 'muted'));
  for (const trip of sorted) trips.append(tripCard(trip, true));
  return [assignment, requests, assignments, trips];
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
  ctx.fillStyle = 'rgba(0, 0, 0, .55)';
  ctx.fillRect(0, 0, width, y);
  ctx.fillRect(0, bottom, width, height - bottom);
  ctx.fillRect(0, y, x, bottom - y);
  ctx.fillRect(right, y, width - right, bottom - y);
  ctx.strokeStyle = '#d8f4a8';
  ctx.lineWidth = Math.max(2, Math.min(width, height) / 135);
  ctx.strokeRect(x, y, right - x, bottom - y);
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
    await saveUpload({ ...request, ...pngs, at: photo.at });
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
    if (online) await refresh();
    if (uploads.length) notice('Foto disimpan di perangkat dan menunggu pengiriman.');
  } catch {
    notice('Foto tersimpan di perangkat. Gunakan Segarkan untuk mencoba pengiriman.', true);
  }
});
$('refresh').onclick = () => perform($('refresh'), refresh);
$('logout').onclick = () => perform($('logout'), async () => {
  const owner = session?.user.id ?? localStorage.getItem(offlineOwner);
  if (session) {
    const { error } = await supabase.auth.signOut({ scope: 'local' });
    if (error) throw new Error('Sesi belum bisa ditutup. Sambungkan perangkat ke internet dan coba lagi.');
  }
  if (session || data) updateAuth('SIGNED_OUT', null);
  if (owner) await clearProfile(owner).catch(() => {});
});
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
  if (!document.hidden && data && !dialog.open && !screen.contains(document.activeElement)) refresh();
});
window.addEventListener('beforeinstallprompt', event => {
  event.preventDefault();
  installPrompt = event;
  $('install').hidden = false;
});
$('install').onclick = () => perform($('install'), async () => {
  if (!installPrompt) return;
  await installPrompt.prompt();
  installPrompt = null;
  $('install').hidden = true;
});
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
    if (dialog.open && !savingPhoto) dialog.close();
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
