import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { decodePhoto, fullFrame, preparePhoto } from "./odometer/photo.js";
import { assessAiReadings } from "./odometer/review.js";
import { formatValue, stamp, send, Pick } from "./bbm-client.jsx";
import { requestIw29 } from "./iw29-client.js";

const statusLabel = {
  TERCATAT: "Tercatat", SAP_MENYUSUL: "SAP menyusul", DISETUJUI: "Disetujui"
};

function useSave(session, onSaving, onDone) {
  const inFlight = useRef(false);
  const [error, setError] = useState("");

  async function save(payload, context) {
    if (inFlight.current) return;
    inFlight.current = true;
    onSaving(true);
    setError("");
    try {
      const response = await send(session, "", payload);
      onDone(await response.json(), context);
    } catch (cause) { setError(cause.message); }
    finally {
      inFlight.current = false;
      onSaving(false);
    }
  }

  return { error, save };
}

function FormActions({ busy, onBack, label }) {
  return <div className="bbm-buttons">
    <button className="primary" disabled={busy}>{busy ? "Menyimpan…" : label}</button>
    <button className="secondary" type="button" disabled={busy} onClick={onBack}>Batal</button>
  </div>;
}

function validateRealization(values) {
  const liters = Number(values.liters.replace(",", "."));
  if (!Number.isFinite(liters) || liters <= 0 || liters > 1000000) {
    return { field: "liters", message: "Isi jumlah liter lebih dari 0 dan maksimal 1.000.000." };
  }
  if (Number(values.odoStart) > 2147483647) {
    return { field: "odoStart", message: "Odometer awal maksimal 2.147.483.647." };
  }
  if (Number(values.odoEnd) > 2147483647) {
    return { field: "odoEnd", message: "Odometer akhir maksimal 2.147.483.647." };
  }
  if (values.odoStart && values.odoEnd && Number(values.odoEnd) < Number(values.odoStart)) {
    return { field: "odoEnd", message: "Odometer akhir harus sama dengan atau lebih besar dari odometer awal." };
  }
  return null;
}

function RealizationForm({ session, metadata, candidate, requestType, onDone, onBack, busy, onSaving }) {
  const cat = metadata.catalog;
  const sap = candidate?.data;
  const lockSap = candidate?.status === "SIAP";
  const match = [...new Set(cat.mapping.filter((row) => row.center === sap?.costCenter && row.section === sap?.plantSection)
    .map((row) => row.unit))];
  const choices = (values) => [...new Set(values)].map((value) => ({ key: value, label: value }));
  const requestId = useRef(null);
  const [invalid, setInvalid] = useState(null);
  const [tripId, setTripId] = useState("");
  const [proof, setProof] = useState(null);
  const [tripOptions, setTripOptions] = useState(null);
  const [lookup, setLookup] = useState({ busy: false, error: "" });
  const manualOdo = useRef(null);
  const { error, save } = useSave(session, onSaving, onDone);
  const invalidProps = (field) => invalid?.field === field
    ? { "aria-invalid": true, "aria-describedby": "bbm-field-error" } : {};

  function submit(event) {
    event.preventDefault();
    if (busy || lookup.busy) return;
    const form = event.currentTarget;
    const info = Object.fromEntries(new FormData(form));
    const problem = validateRealization(info);
    if (problem) {
      setInvalid(problem);
      form.elements.namedItem(problem.field).focus();
      return;
    }
    setInvalid(null);
    const input = { ...info, action: candidate ? "approve" : "manual", snapshot: candidate?.snapshot_key,
      delivered: info.delivered === "on", ...(proof && { odoTripId: proof.id, odoTripRevision: proof.revision }) };
    const payload = JSON.stringify(input);
    if (requestId.current?.payload !== payload) requestId.current = { payload, id: crypto.randomUUID() };
    save({ ...input, requestId: requestId.current.id }, { day: info.day, notif: info.notif });
  }

  function applyTrip(form, next) {
    const driver = cat.drivers.find((driver) => driver.name.trim().toUpperCase() === next.driver.trim().toUpperCase());
    const vehicle = cat.vehicles.find((vehicle) => vehicle.key === next.vehicleId);
    if (!driver || !vehicle) throw new Error("Pengemudi atau kendaraan perjalanan sudah tidak aktif di master BBM.");
    form.elements.namedItem("driver").value = driver.name;
    form.elements.namedItem("vehicle").value = vehicle.key;
    const start = form.elements.namedItem("odoStart");
    const end = form.elements.namedItem("odoEnd");
    if (!proof) manualOdo.current = { start: start.value, end: end.value };
    start.value = next.odoStart;
    end.value = next.odoEnd;
    setProof(next);
    setInvalid(null);
  }

  async function searchTrips(form) {
    const day = form.elements.namedItem("day").value;
    const driver = form.elements.namedItem("driver").value;
    const vehicle = form.elements.namedItem("vehicle").value;
    if (!day || !driver || !vehicle) {
      setLookup({ busy: false, error: "Isi tanggal penyaluran serta pilih pengemudi dan kendaraan terlebih dahulu." });
      return;
    }
    setTripOptions(null);
    setLookup({ busy: true, error: "" });
    try {
      const query = new URLSearchParams({ view: "odometerTrips", day, driver, vehicle });
      const response = await send(session, query);
      setTripOptions(await response.json());
      setLookup({ busy: false, error: "" });
    } catch (cause) {
      setLookup({ busy: false, error: cause.message });
    }
  }

  async function loadTrip(form) {
    const id = tripId.trim();
    if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)) {
      setLookup({ busy: false, error: "Isi ID perjalanan dari PWA Odometer." });
      return;
    }
    setLookup({ busy: true, error: "" });
    try {
      const response = await send(session, "view=odometer&tripId=" + encodeURIComponent(id));
      applyTrip(form, await response.json());
      setTripOptions(null);
      setLookup({ busy: false, error: "" });
    } catch (cause) {
      detachTrip(form);
      setLookup({ busy: false, error: cause.message });
    }
  }

  function detachTrip(form) {
    if (!proof) return;
    form.elements.namedItem("odoStart").value = manualOdo.current.start;
    form.elements.namedItem("odoEnd").value = manualOdo.current.end;
    setProof(null);
  }

  function pickTrip(event) {
    const form = event.target.form;
    const next = tripOptions.trips.find((trip) => trip.id === event.target.value);
    setTripId("");
    setLookup({ busy: false, error: "" });
    if (!next) {
      detachTrip(form);
      return;
    }
    try { applyTrip(form, next); } catch (cause) {
      detachTrip(form);
      setLookup({ busy: false, error: cause.message });
    }
  }

  const titleId = requestType ? "bbm-fuel-entry-title" : "bbm-entry-title";
  return <section className="bbm-inset" aria-labelledby={titleId}>
    <h2 id={titleId}>{candidate ? "Catat penyaluran aktual BBM" : "Input realisasi manual"}</h2>
    {lockSap && <p>Nomor, status SAP, jenis BBM, dan liter mengikuti kandidat yang sudah siap.</p>}
    <form className="bbm-form" onSubmit={submit}
      onChange={(event) => {
        if (invalid && [invalid.field, "odoStart"].includes(event.target.name)) setInvalid(null);
        if (["day", "vehicle", "driver"].includes(event.target.name)) {
          setTripOptions(null);
          detachTrip(event.currentTarget);
          setLookup({ busy: false, error: proof ? "Pilihan tanggal, pengemudi, atau kendaraan berubah. Ambil kembali bacaan bila sesuai." : "" });
        }
      }}>
      <fieldset className="bbm-fields" disabled={busy || lookup.busy}>
        <legend>Identitas transaksi</legend>
        <label>Tanggal penyaluran (WITA)<input name="day" type="date" min={sap?.day || "2000-01-01"} max={metadata.today} defaultValue={metadata.today} required /></label>
        <label>Nomor notifikasi<input name="notif" pattern="[0-9]{6,20}" inputMode="numeric" defaultValue={candidate?.notif} readOnly={!!candidate} required /></label>
        <label>Nomor order<input name="order" pattern="[0-9]{5,20}" inputMode="numeric" defaultValue={sap?.order} readOnly={lockSap} required={!candidate} /></label>
        {candidate && <label>Status SAP<input name="sapStatus" maxLength={50} defaultValue={sap?.userStatus} readOnly={lockSap} /></label>}
        <label>Nama pemohon<input name="requester" maxLength={160} required /></label>
        <Pick title="Unit kerja" name="unit" required initial={match.length === 1 ? match[0] : ""}
          values={cat.units.map((row) => ({ key: row.unit, label: row.unit + " · " + row.dept }))} />
      </fieldset>
      <fieldset className="bbm-fields" disabled={busy || lookup.busy}>
        <legend>Penyaluran dan kendaraan</legend>
        <Pick title="Kategori" name="category" required values={choices(["Dinas", "Pribadi"])} />
        {lockSap ? <label>Jenis BBM<input name="fuel" value={sap.fuel} readOnly /></label>
          : <Pick title="Jenis BBM" name="fuel" required initial={sap?.fuel} values={choices(cat.rates.map((row) => row.fuel))} />}
        <label>Liter<input name="liters" inputMode="decimal" pattern="[0-9]{1,7}([.,][0-9]{1,6})?" defaultValue={sap?.liters ?? ""} readOnly={lockSap}
          required {...invalidProps("liters")} /></label>
        {!requestType && <Pick title="Pengemudi" name="driver" required values={choices(cat.drivers.map((row) => row.name))} />}
        {requestType !== "POOL" && <Pick title={requestType ? "Kendaraan penerima (opsional)" : "Kendaraan"}
          name="vehicle" required={!requestType} placeholder={requestType ? "Tanpa kendaraan penerima" : undefined}
          values={cat.vehicles.map((row) => ({ key: row.key, label: row.plate }))} />}
        {!requestType && <label>Tujuan<input name="destination" maxLength={240} required /></label>}
        {!requestType && <>
        <div className="bbm-odo-lookup">
          <button className="secondary" type="button"
            onClick={(event) => searchTrips(event.currentTarget.form)}>Cari perjalanan terverifikasi</button>
          {tripOptions?.trips.length > 0 && <label>Perjalanan terverifikasi
            <select value={proof?.id ?? ""} onChange={pickTrip}>
              <option value="">Pilih perjalanan</option>
              {tripOptions.trips.map((trip) => <option key={trip.id} value={trip.id}>
                {stamp.format(new Date(trip.endAt))} WITA · {trip.destination} · {formatValue(trip.odoStart)} → {formatValue(trip.odoEnd)} km
              </option>)}
            </select>
          </label>}
          {tripOptions?.trips.length === 0 && <p role="status">Belum ada perjalanan terverifikasi untuk pilihan ini.</p>}
          {tripOptions?.more && <p role="status">Menampilkan 30 perjalanan terbaru. Gunakan ID bila perjalanan tidak muncul.</p>}
        </div>
        <div className="bbm-odo-lookup">
          <label>ID perjalanan Odometer<input value={tripId} maxLength={36} disabled={lookup.busy}
            onChange={(event) => {
              setTripId(event.target.value); detachTrip(event.target.form); setLookup({ busy: false, error: "" });
            }} onKeyDown={(event) => {
              if (event.key === "Enter") { event.preventDefault(); loadTrip(event.target.form); }
            }} /></label>
          <button className="secondary" type="button" disabled={lookup.busy}
            onClick={(event) => loadTrip(event.currentTarget.form)}>{lookup.busy ? "Memeriksa…" : "Ambil dari perjalanan"}</button>
          {proof && <button className="secondary" type="button" onClick={(event) => {
            setTripId(""); detachTrip(event.currentTarget.form);
          }}>Lepas perjalanan</button>}
          {proof && <p role="status">Bacaan terverifikasi · {proof.plate} · {proof.driver}</p>}
          {lookup.error && <p className="error" role="alert">{lookup.error}</p>}
        </div>
        {[["odoStart", "Odometer awal"], ["odoEnd", "Odometer akhir"]].map(([field, label]) =>
          <label key={field}>{label}<input name={field} inputMode="numeric" pattern="[0-9]{1,10}"
            readOnly={!!proof} {...invalidProps(field)} /></label>)}
        </>}
        <label>Catatan<textarea name="note" maxLength={500} rows={2} /></label>
        {candidate && <label className="bbm-check"><input name="delivered" type="checkbox" required /> BBM sudah disalurkan</label>}
      </fieldset>
      {invalid && <p id="bbm-field-error" className="error" role="alert">{invalid.message}</p>}
      {!invalid && error && <p className="error" role="alert">{error}</p>}
      <FormActions busy={busy || lookup.busy} onBack={onBack} label="Simpan penyaluran" />
    </form>
  </section>;
}

const tripLabels = { WAITING: "Menunggu berangkat", ACTIVE: "Dalam perjalanan", REVIEW: "Selesai", VERIFIED: "Selesai" };

async function odometerAction(session, action, input) {
  const reply = await fetch("/api/odometer", { method: "POST",
    headers: { Authorization: "Bearer " + session.access_token, "Content-Type": "application/json" },
    body: JSON.stringify({ action, input }) });
  const result = await reply.json();
  if (!reply.ok) throw new Error(result.error ?? "Pencatatan odometer gagal.");
  return result;
}

function AvailableAsset({ title, options, name, id, label }) {
  const [search, setSearch] = useState("");
  return <>
    <label>Cari {title.toLowerCase()}<input type="search" value={search}
      onChange={event => setSearch(event.target.value)} /></label>
    <label>{title}<select name={name} required defaultValue="">
      <option value="">Pilih</option>
      {options.filter(item => item[label].toLocaleLowerCase().includes(search.trim().toLocaleLowerCase()))
        .map(item => <option key={item[id]} value={item[id]} disabled={item.busy}>
          {item[label]}{item.busy ? " · Sedang bertugas" : ""}
        </option>)}
    </select></label>
  </>;
}

function PoolTripControls({ trip, session, busy, run, reload, aiAvailable }) {
  const stage = trip.status === "WAITING" ? "start" : trip.status === "ACTIVE" ? "end" : null;
  const phaseLabel = stage === "start" ? "awal" : "akhir";
  const [method, setMethod] = useState("photo");
  const photoRequest = useRef(null);
  const base = { tripId: trip.id, revision: trip.revision };
  const [proof, setProof] = useState({});
  const assessment = assessAiReadings(trip);
  const start = trip.finalStart ?? (assessment.canPrefill ? trip.start.ai.read.value : "");
  const end = trip.finalEnd ?? (assessment.canPrefill ? trip.end.ai.read.value : "");
  async function saveStage(event) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    await run(async () => {
      const enteredAt = form.get("at");
      const at = enteredAt ? new Date(enteredAt + "+08:00").toISOString() : new Date().toISOString();
      if (method === "manual") {
        return odometerAction(session, "poolManual", { ...base, stage, at, km: Number(form.get("km")), reason: form.get("reason") });
      }
      const file = form.get("photo");
      const key = [file.name, file.size, file.lastModified, enteredAt].join("|");
      if (photoRequest.current?.key !== key) {
        const image = await decodePhoto(file);
        try {
          const { blob } = await preparePhoto(image, fullFrame);
          const png = await new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(reader.result.split(",")[1]);
            reader.onerror = () => reject(reader.error);
            reader.readAsDataURL(blob);
          });
          photoRequest.current = { key, input: { ...base, stage, at, pool: true, png, uploadId: crypto.randomUUID() } };
        } finally { image.close(); }
      }
      return odometerAction(session, "capture", photoRequest.current.input);
    });
  }
  return <>
    <p role="status"><strong>{tripLabels[trip.status]}</strong> · {trip.driverName} · {trip.plate} · {trip.destination}</p>
    <p>Odometer awal {formatValue(trip.finalStart)} km · Odometer akhir {formatValue(trip.finalEnd)} km · Jarak {formatValue(trip.distance)} km</p>
    {["start", "end"].filter(phase => trip[phase]).map(phase =>
      <div key={phase} className="bbm-trip-proof">
        <button type="button" className="secondary" disabled={busy} onClick={async () => {
          try {
            const result = await odometerAction(session, "proof", { tripId: trip.id, stage: phase });
            setProof(old => ({ ...old, [phase]: { url: result.url } }));
          } catch (error) { setProof(old => ({ ...old, [phase]: { error: error.message } })); }
        }}>Lihat foto {phase === "start" ? "awal" : "akhir"}</button>
        {proof[phase]?.url && <img src={proof[phase].url} alt={"Bukti odometer " + (phase === "start" ? "awal" : "akhir")} />}
        {proof[phase]?.error && <p role="alert">{proof[phase].error}</p>}
      </div>)}
    {stage && <details>
      <summary>Catat odometer {phaseLabel} sebagai admin</summary>
      <form className="bbm-form" onSubmit={saveStage}>
        <fieldset className="bbm-fields" disabled={busy}>
          <label>Metode<select value={method} onChange={event => setMethod(event.target.value)}>
            <option value="photo">Foto odometer</option><option value="manual">Input angka manual</option>
          </select></label>
          <label>Waktu kejadian (WITA)<input type="datetime-local" name="at" step="1" />
            <small>Kosongkan untuk waktu sekarang.</small></label>
          {method === "photo" ? <label>Foto odometer {phaseLabel}
            <input type="file" name="photo" accept="image/*" capture="environment" required /></label> : <>
              <label>Odometer {phaseLabel} (km)<input type="number" name="km" min="0" max="99999999" required /></label>
              <label>Alasan input manual<input name="reason" maxLength={250} required /></label>
            </>}
        </fieldset>
        <button type="submit" className="primary" disabled={busy}>Simpan odometer {phaseLabel}</button>
      </form>
    </details>}
    {trip.status === "REVIEW" && aiAvailable && trip.start && trip.end && <button type="button"
      className="secondary" disabled={busy} onClick={() => reload(() => odometerAction(session, "readPhotos", { tripId: trip.id }))}>
      Baca foto odometer
    </button>}
    {trip.status === "REVIEW" && assessment.warning && <p role="status">{assessment.warning}</p>}
    {["REVIEW", "VERIFIED"].includes(trip.status) && <details open={trip.status === "REVIEW"}>
      <summary>{trip.status === "REVIEW" ? "Konfirmasi bacaan dari bukti" : "Koreksi bacaan odometer"}</summary>
      <form key={start + ":" + end} className="bbm-form" onSubmit={event => {
      event.preventDefault();
      const fields = new FormData(event.currentTarget);
      run(() => odometerAction(session, "review", { ...base, start: Number(fields.get("start")),
        end: Number(fields.get("end")), reason: fields.get("reason") }));
    }}>
      <fieldset className="bbm-fields" disabled={busy}>
        <label>Odometer awal (km)<input name="start" type="number" min="0" max="99999999" defaultValue={start} required /></label>
        <label>Odometer akhir (km)<input name="end" type="number" min="0" max="99999999" defaultValue={end} required /></label>
        <label>Alasan<input name="reason" maxLength={250} defaultValue={trip.status === "REVIEW" ? "Bacaan diperiksa admin." : ""} required /></label>
      </fieldset>
      <button type="submit" className="primary" disabled={busy}>Sahkan bacaan odometer</button>
      </form>
    </details>}
  </>;
}

function CandidateWorkflow({ session, initialCandidate, completionOnly, busy, onSaving, onSaved, guard }) {
  const [candidate, setCandidate] = useState(initialCandidate);
  const [state, setState] = useState(null);
  const [kind, setKind] = useState("");
  const [step, setStep] = useState("overview");
  const [error, setError] = useState("");
  const [feedback, setFeedback] = useState("");
  const stepContent = useRef(null);
  const previousStep = useRef(step);
  const query = "view=request&notif=" + encodeURIComponent(initialCandidate.notif);
  const trip = state?.trip;
  const realization = state?.realization;
  const realized = state?.realized || Boolean(realization);
  const canComplete = realization?.status === "SAP_MENYUSUL";
  const canRealize = !completionOnly && !realized && (state?.requestType === "BBM_ONLY" || trip);
  const back = () => guard(() => setStep("overview"));

  async function load(signal, refreshCandidate = false) {
    setError("");
    try {
      const [result, latest] = await Promise.all([
        send(session, query).then(response => response.json()),
        refreshCandidate ? requestIw29(session, "?view=candidate&notif=" + encodeURIComponent(initialCandidate.notif)) : null
      ]);
      if (signal?.aborted) return;
      if (latest?.row) setCandidate(latest.row);
      setState(result);
      setKind(result.requestType ?? "");
    } catch (cause) {
      if (!signal?.aborted) setError(cause.message);
    }
  }

  useEffect(() => {
    const abort = new AbortController();
    load(abort.signal);
    return () => abort.abort();
  }, [query, session.access_token]);
  useLayoutEffect(() => {
    if (previousStep.current === step) return;
    previousStep.current = step;
    stepContent.current.focus();
  }, [step]);

  async function run(action, operation) {
    setError("");
    onSaving(true);
    try {
      const result = await action();
      if (operation === "request") {
        setState(old => ({ ...old, ...result }));
        if (result.trip) {
          setFeedback("Penugasan dikirim ke driver.");
          setStep("overview");
        }
        else if (kind === "BBM_ONLY") {
          setFeedback("Jenis permintaan tersimpan.");
          setStep("fuel");
        } else setFeedback("Penugasan dibatalkan.");
      } else {
        setState(old => ({ ...old, trip: result }));
        if (operation === "reading") setFeedback("Odometer tersimpan.");
      }
      onSaved();
    } catch (cause) { setError(cause.message); }
    finally { onSaving(false); }
  }

  function process(fields) {
    return run(async () => (await send(session, "", {
      action: "processRequest", snapshot: candidate.snapshot_key, requestType: kind, ...fields
    })).json(), "request");
  }

  function finish(receipt, transaction) {
    setFeedback((step === "complete" ? "Data SAP diperbarui" : "Penyaluran tersimpan") +
      " · " + (statusLabel[receipt.status] ?? receipt.status));
    setState(old => ({ ...old, realized: true, realization: {
      ...old.realization, id: receipt.id, status: receipt.status, revision: receipt.revision, ...transaction
    } }));
    onSaved();
    setStep("overview");
    load();
  }

  const showType = state && !completionOnly && !trip && !realized &&
    (step === "classify" || (step === "overview" && state.requestType !== "BBM_ONLY"));

  return <div className="operation-step" tabIndex={-1} ref={stepContent}>
    {feedback && <p className="operation-success" role="status">{feedback}</p>}
    {error && <p className="error" role="alert">{error}</p>}
    {!state && !error && <p role="status">Memuat status notifikasi…</p>}
    {state && <dl className="operation-summary">
      <div><dt>Status SAP</dt><dd>{candidate.data.userStatus || "—"}</dd></div>
      <div><dt>Penyaluran BBM</dt><dd>{statusLabel[realization?.status] ?? (realized ? "Tercatat" : "Belum tercatat")}</dd></div>
      {!completionOnly && trip && <div><dt>Trip</dt><dd>{tripLabels[trip.status]} · {trip.plate}
        {trip.status === "REVIEW" && " · Bacaan perlu disahkan"}</dd></div>}
    </dl>}
    {showType &&
        <form className="bbm-form" onSubmit={event => {
          event.preventDefault();
          process({ operation: "save", ...Object.fromEntries(new FormData(event.currentTarget)) });
        }}>
          <fieldset className="bbm-fields" disabled={busy}>
            <label>Jenis permintaan SAP<select value={kind} onChange={event => setKind(event.target.value)} required>
              <option value="">Pilih jenis permintaan</option><option value="POOL">Permintaan kendaraan pool</option>
              <option value="BBM_ONLY">Permintaan BBM saja</option>
            </select></label>
            {kind === "POOL" && <>
              <AvailableAsset title="Driver" options={state.drivers} name="driverId" id="id" label="name" />
              <AvailableAsset title="Kendaraan" options={state.vehicles} name="vehicleId" id="id" label="plate" />
              <label>Tujuan<input name="destination" maxLength={120} required /></label>
            </>}
          </fieldset>
          {kind && <div className="bbm-buttons"><button type="submit" className="primary" disabled={busy}>
            {kind === "POOL" ? "Tugaskan driver dan kendaraan" : "Simpan jenis permintaan"}
          </button>
            {step === "classify" && <button type="button" className="secondary" disabled={busy}
              onClick={() => guard(() => { setKind(state.requestType); setStep("overview"); })}>Kembali ke ringkasan</button>}
          </div>}
        </form>}
    {state && step === "overview" && <>
      {completionOnly && !canComplete && <p>Tidak ada data SAP yang perlu dilengkapi untuk notifikasi ini.</p>}
      {trip && <section className="operation-trip" aria-label="Ringkasan trip">
        <strong>{trip.driverName} · {trip.plate}</strong><p>Tujuan {trip.destination}</p>
        {trip.distance != null && <p>Odometer {formatValue(trip.finalStart)}–{formatValue(trip.finalEnd)} km · Jarak {formatValue(trip.distance)} km</p>}
      </section>}
      <div className="bbm-buttons operation-actions">
        {trip?.status === "REVIEW" && <button type="button" className="primary" disabled={busy} onClick={() => setStep("odometer")}>Tinjau bacaan odometer</button>}
        {canComplete && <button type="button" className={trip?.status === "REVIEW" ? "secondary" : "primary"}
          disabled={busy} onClick={() => setStep("complete")}>Lengkapi SAP</button>}
        {canRealize && <button type="button" className={trip ? "secondary" : "primary"}
          disabled={busy} onClick={() => setStep("fuel")}>Catat penyaluran BBM</button>}
        {canRealize && !trip && <button type="button" className="secondary" disabled={busy}
          onClick={() => setStep("classify")}>Ubah jenis permintaan</button>}
        {trip && trip.status !== "REVIEW" && <button type="button" className="secondary" disabled={busy} onClick={() => setStep("odometer")}>
          {trip.status === "VERIFIED" ? "Lihat bacaan dan bukti" : "Bantuan pencatatan odometer"}
        </button>}
        {trip?.status === "WAITING" && !realized && <button type="button" className="secondary" disabled={busy}
          onClick={() => setStep("cancel")}>Batalkan penugasan</button>}
      </div>
    </>}
    {step === "fuel" && canRealize && <OperationMaster session={session}>{metadata =>
      <RealizationForm session={session} metadata={metadata} candidate={candidate} requestType={state.requestType}
        onDone={finish} onBack={back} busy={busy} onSaving={onSaving} />
    }</OperationMaster>}
    {step === "complete" && canComplete && <CompleteForm row={realization} session={session} onDone={finish}
      onBack={back} busy={busy} onSaving={onSaving} />}
    {step === "odometer" && trip && <section className="bbm-workflow-trip">
      <h3>Pencatatan odometer</h3>
      <PoolTripControls key={trip.revision} trip={trip} session={session} run={action => run(action, "reading")} busy={busy}
        aiAvailable={state.aiAvailable}
        reload={action => run(async () => { await action(); return (await (await send(session, query)).json()).trip; })} />
      <button type="button" className="secondary" onClick={back} disabled={busy}>Kembali ke ringkasan</button>
    </section>}
    {step === "cancel" && trip && <div className="bbm-buttons">
      <p>Batalkan penugasan {trip.driverName} untuk {trip.plate}?</p>
      <button type="button" className="secondary" onClick={back} disabled={busy}>Kembali ke ringkasan</button>
      <button type="button" className="primary" disabled={busy} onClick={async () => {
        await process({ operation: "cancel", revision: trip.revision });
        setStep("overview");
      }}>Ya, batalkan penugasan</button>
    </div>}
    {step === "overview" && <button type="button" className="secondary operation-refresh" disabled={busy}
      onClick={() => guard(() => load(undefined, true))}>Muat ulang status</button>}
  </div>;
}

function OperationMaster({ session, children }) {
  const [master, setMaster] = useState(null);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let active = true;
    setError("");
    send(session, "view=master").then(response => response.json()).then(value => {
      if (!active) return;
      if (value.catalog) setMaster(value);
      else setError("Master BBM belum tersedia.");
    }).catch(cause => { if (active) setError(cause.message); });
    return () => { active = false; };
  }, [session.access_token, attempt]);
  if (error) return <div><p className="error" role="alert">{error}</p>
    <button type="button" className="secondary" onClick={() => setAttempt(old => old + 1)}>Coba lagi</button></div>;
  return master ? children(master) : <p role="status">Memuat master BBM…</p>;
}

function CompleteForm({ row, session, onDone, onBack, busy, onSaving }) {
  const { error, save } = useSave(session, onSaving, onDone);
  return <section className="bbm-inset" aria-labelledby="bbm-entry-title">
    <h2 id="bbm-entry-title">Lengkapi SAP · {row.notif}</h2>
    <p>Perbarui nomor order dan status dari SAP untuk notifikasi ini.</p>
    <form className="bbm-form" onSubmit={(event) => {
      event.preventDefault();
      if (busy) return;
      const values = Object.fromEntries(new FormData(event.currentTarget));
      save({ action: "complete", id: row.id, revision: row.revision, ...values }, { day: row.day, notif: row.notif });
    }}>
      <fieldset className="bbm-fields" disabled={busy}>
        <legend>Data SAP</legend>
        <label>Nomor order<input name="order" defaultValue={row.sap_order} pattern="[0-9]{5,20}" inputMode="numeric" /></label>
        <label>Status SAP<input name="sapStatus" defaultValue={row.sap_status} maxLength={50} /></label>
      </fieldset>
      {error && <p className="error" role="alert">{error}</p>}
      <FormActions busy={busy} onBack={onBack} label="Simpan perubahan" />
    </form>
  </section>;
}

export default function BbmOperation({ session, operation, opener, onClose, onChanged }) {
  const dialog = useRef(null);
  const title = useRef(null);
  const discard = useRef(null);
  const dirty = useRef(false);
  const [pendingExit, setPendingExit] = useState(null);
  const [busy, setBusy] = useState(false);
  const [manualReceipt, setManualReceipt] = useState(null);
  const manual = operation.kind === "manual";
  const caption = manual ? "Input penyaluran manual" :
    (operation.kind === "complete" ? "Lengkapi SAP · " : "Proses notifikasi ") + operation.row.notif;

  useLayoutEffect(() => {
    const node = dialog.current;
    node.showModal();
    title.current.focus();
    return () => {
      node.close();
      if (opener?.isConnected) opener.focus({ preventScroll: true });
    };
  }, [opener]);

  useEffect(() => {
    if (pendingExit) discard.current?.focus();
  }, [pendingExit]);

  function guard(action) {
    if (busy) return;
    if (dirty.current) setPendingExit(() => action);
    else action();
  }

  return <dialog ref={dialog} className="bbm-operation" aria-labelledby="operation-title"
    onCancel={event => { event.preventDefault(); guard(onClose); }}>
    <div className="operation-layout">
      <header className="operation-header">
        <div><h2 id="operation-title" ref={title} tabIndex={-1}>{caption}</h2>
          {!manual && operation.row.data.description && <p>{operation.row.data.description}</p>}
        </div>
        <button type="button" className="secondary" disabled={busy} onClick={() => guard(onClose)}>Tutup</button>
      </header>
      {pendingExit && <div className="operation-discard" role="alert">
        <strong>Perubahan belum disimpan.</strong>
        <div className="bbm-buttons">
          <button type="button" ref={discard} className="primary" onClick={() => {
            setPendingExit(null);
            title.current.focus();
          }}>Lanjut mengisi</button>
          <button type="button" className="secondary" onClick={() => {
            dirty.current = false;
            setPendingExit(null);
            pendingExit();
          }}>Buang perubahan</button>
        </div>
      </div>}
      <div className="operation-body" inert={Boolean(pendingExit)} aria-busy={busy}
        onChangeCapture={event => {
          if (event.target.matches("input:not([type=search]), select, textarea")) dirty.current = true;
        }}>
        {manual ? manualReceipt ? <p className="operation-success" role="status">
          Penyaluran tersimpan · Notifikasi {manualReceipt.notif}
        </p> : <OperationMaster session={session}>{metadata =>
          <RealizationForm session={session} metadata={metadata} busy={busy} onSaving={setBusy}
            onBack={() => guard(onClose)} onDone={(_reply, transaction) => {
              dirty.current = false;
              setManualReceipt(transaction);
              onChanged?.();
            }} />
        }</OperationMaster> : <CandidateWorkflow session={session} initialCandidate={operation.row}
          completionOnly={operation.kind === "complete"} busy={busy} onSaving={setBusy}
          onSaved={() => { dirty.current = false; onChanged?.(); }} guard={guard} />}
      </div>
    </div>
  </dialog>;
}
