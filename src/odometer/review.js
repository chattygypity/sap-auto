export function assessAiReadings(trip) {
  const start = trip.start?.ai?.read;
  const end = trip.end?.ai?.read;
  if (!Number.isInteger(start?.value) || !Number.isInteger(end?.value)) return { canPrefill: false, warning: "" };

  const distance = end.value - start.value;
  const hours = (Date.parse(trip.endAt) - Date.parse(trip.startAt)) / 3_600_000;
  if (distance < 0) return { canPrefill: false, warning: "Usulan odometer akhir lebih kecil dari awal." };
  if (distance > 1000 || (hours >= 0 && distance > 2 + 130 * hours)) {
    return { canPrefill: false, warning: "Selisih usulan AI terlalu besar untuk durasi perjalanan. Periksa kedua foto." };
  }
  if (start.inferredUnit || end.inferredUnit) {
    return { canPrefill: false, warning: "Periksa satuan kilometer pada bukti foto sebelum menyimpan." };
  }
  return { canPrefill: true, warning: "" };
}
