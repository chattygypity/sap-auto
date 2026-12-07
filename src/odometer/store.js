let connection;

function open() {
  if (!connection) {
    connection = new Promise((resolve, reject) => {
      const request = indexedDB.open('sap-auto-web-odometer', 1);
      request.onupgradeneeded = () => {
        request.result.createObjectStore('profile');
        request.result.createObjectStore('uploads', { keyPath: 'uploadId' });
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }
  return connection;
}

async function transact(name, mode, run) {
  const db = await open();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(name, mode);
    const request = run(tx.objectStore(name));
    tx.oncomplete = () => resolve(request.result);
    tx.onabort = () => reject(tx.error || new Error('Penyimpanan lokal gagal.'));
  });
}

export const loadProfile = owner => transact('profile', 'readonly', store => store.get(owner));
export const saveProfile = value => transact('profile', 'readwrite', store => store.put(value, value.actor.id));
export const clearProfile = owner => transact('profile', 'readwrite', store => store.delete(owner));
export const saveUpload = value => transact('uploads', 'readwrite', store => store.put(value));
export const removeUpload = key => transact('uploads', 'readwrite', store => store.delete(key));
function updateDraft(key, owner, update) {
  return transact('uploads', 'readwrite', store => {
    const request = store.get(key);
    request.onsuccess = () => {
      const draft = request.result;
      if (draft?.owner === owner && draft.awaitingReport) update(store, draft);
    };
    return request;
  });
}

export const releaseUpload = (key, owner) => updateDraft(key, owner, (store, draft) => {
  store.put({ ...draft, awaitingReport: false });
});
export const discardDraft = (key, owner) => updateDraft(key, owner, store => store.delete(key));
export async function loadUploads(owner) {
  if (!owner) return [];
  const entries = await transact('uploads', 'readonly', store => store.getAll());
  return entries.filter(entry => entry.owner === owner).sort((a, b) => a.at.localeCompare(b.at) ||
    (a.stage === b.stage ? 0 : a.stage === 'start' ? -1 : 1));
}
