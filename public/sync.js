// Local copy + sync with the API.
// The app always reads from the local copy (fast, works offline). Every change is applied
// locally first and put in a queue; the queue is sent to the server when there is a connection.
// Writes are upserts / patches / deletes with client-made ids, so replaying them is safe.

export const TABLES = ['items', 'prices', 'lists', 'list_items', 'recipes', 'recipe_ingredients', 'trips', 'settings'];
const LS_STATE = 'bd_state_v1';
const LS_QUEUE = 'bd_queue_v1';

export const status = { authed: null, online: true, pending: 0, version: 0, error: '', loaded: false };

const listeners = new Set();
const emptyState = () => Object.fromEntries(TABLES.map((t) => [t, []]));

function loadJson(key, fallback) {
  try {
    const v = JSON.parse(localStorage.getItem(key));
    return v ?? fallback;
  } catch {
    return fallback;
  }
}
function saveJson(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* storage full or blocked: the app keeps working from memory */
  }
}

let state = loadJson(LS_STATE, null);
export const hasCache = !!state;
if (!state) state = emptyState();
for (const t of TABLES) if (!Array.isArray(state[t])) state[t] = [];
let queue = loadJson(LS_QUEUE, []);
status.pending = queue.length;

export const getState = () => state;
export function subscribe(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
const emit = () => listeners.forEach((fn) => fn());

export const uid = () => crypto.randomUUID();
export const nowIso = () => new Date().toISOString();
export const todayStr = () => new Date().toLocaleDateString('sv-SE'); // YYYY-MM-DD in local time

// ---------------------------------------------------------------- applying changes locally

function applyOp(st, op) {
  const rows = st[op.table];
  if (op.type === 'upsert') {
    const i = rows.findIndex((r) => r.id === op.row.id);
    if (i >= 0) rows[i] = { ...rows[i], ...op.row };
    else rows.push({ ...op.row });
  } else if (op.type === 'patch') {
    const r = rows.find((x) => x.id === op.id);
    if (r) Object.assign(r, op.patch);
  } else if (op.type === 'delete') {
    st[op.table] = rows.filter((r) => r.id !== op.id);
    // same cascades as the database
    if (op.table === 'items') {
      st.prices = st.prices.filter((p) => p.item_id !== op.id);
      st.list_items = st.list_items.filter((l) => l.item_id !== op.id);
      st.recipe_ingredients = st.recipe_ingredients.filter((r) => r.item_id !== op.id);
    }
    if (op.table === 'recipes') {
      st.recipe_ingredients = st.recipe_ingredients.filter((r) => r.recipe_id !== op.id);
    }
    if (op.table === 'lists') {
      st.list_items = st.list_items.filter((l) => l.list_id !== op.id);
      st.trips.forEach((t) => {
        if (t.list_id === op.id) t.list_id = null;
      });
    }
  }
}

function mutate(op) {
  applyOp(state, op);
  queue.push(op);
  saveJson(LS_STATE, state);
  saveJson(LS_QUEUE, queue);
  status.pending = queue.length;
  emit();
  flush();
}

export const upsert = (table, row) => mutate({ type: 'upsert', table, row: { ...row } });
export const patch = (table, id, p) => mutate({ type: 'patch', table, id, patch: { ...p } });
export const remove = (table, id) => mutate({ type: 'delete', table, id });

// ---------------------------------------------------------------- talking to the server

async function api(method, path, body) {
  const res = await fetch(path, {
    method,
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', 'X-BD': '1' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let data = null;
  try {
    data = await res.json();
  } catch {
    /* no JSON body */
  }
  return { status: res.status, ok: res.ok, data };
}

function send(op) {
  if (op.type === 'upsert') return api('POST', `/api/${op.table}`, op.row);
  if (op.type === 'patch') return api('PATCH', `/api/${op.table}/${op.id}`, op.patch);
  return api('DELETE', `/api/${op.table}/${op.id}`);
}

let flushing = false;
let pulling = false;
let needPull = false;

export async function flush() {
  if (flushing) return;
  flushing = true;
  try {
    while (queue.length) {
      let r;
      try {
        r = await send(queue[0]);
      } catch {
        status.online = false;
        break;
      }
      status.online = true;
      if (r.status === 401) {
        status.authed = false;
        break;
      }
      if (r.ok) {
        queue.shift();
        saveJson(LS_QUEUE, queue);
        if (r.data && r.data.version === status.version + 1) status.version = r.data.version;
        else needPull = true; // someone else changed something in between
        continue;
      }
      if (r.status >= 500 || r.status === 429) {
        status.error = (r.data && r.data.error) || 'Serverfout';
        break;
      }
      // The server refuses this change for good (e.g. it refers to something deleted elsewhere): drop it.
      console.warn('Change rejected by server and dropped:', queue[0], r.data);
      queue.shift();
      saveJson(LS_QUEUE, queue);
      needPull = true;
    }
  } finally {
    flushing = false;
    status.pending = queue.length;
    emit();
  }
  if (needPull && queue.length === 0) {
    needPull = false;
    await pull();
  }
}

export async function pull() {
  if (pulling) return;
  pulling = true;
  try {
    const r = await api('GET', '/api/state');
    status.online = true;
    if (r.status === 401) {
      status.authed = false;
      return;
    }
    if (!r.ok) {
      status.error = (r.data && r.data.error) || 'Fout bij ophalen';
      return;
    }
    status.authed = true;
    status.error = '';
    const fresh = emptyState();
    for (const t of TABLES) fresh[t] = r.data[t] || [];
    for (const op of queue) applyOp(fresh, op); // keep changes that are not sent yet
    state = fresh;
    status.version = r.data.version;
    saveJson(LS_STATE, state);
  } catch {
    status.online = false;
  } finally {
    pulling = false;
    status.loaded = true;
    emit();
  }
}

async function checkVersion() {
  if (queue.length || pulling || flushing || status.authed !== true) return;
  try {
    const r = await api('GET', '/api/version');
    if (r.status === 401) {
      status.authed = false;
      emit();
      return;
    }
    status.online = true;
    if (r.ok && r.data.version !== status.version) await pull();
    else emit();
  } catch {
    status.online = false;
    emit();
  }
}

export async function login(passcode) {
  try {
    const r = await api('POST', '/api/login', { passcode });
    if (!r.ok) return { ok: false, error: (r.data && r.data.error) || 'Inloggen mislukt' };
    status.authed = true;
    await pull();
    flush();
    return { ok: true };
  } catch {
    return { ok: false, error: 'Geen verbinding' };
  }
}

export async function logout() {
  try {
    await api('POST', '/api/logout');
  } catch {
    /* ignore */
  }
  localStorage.removeItem(LS_STATE);
  localStorage.removeItem(LS_QUEUE);
  state = emptyState();
  queue = [];
  status.pending = 0;
  status.authed = false;
  emit();
}

export function start() {
  pull().then(flush);
  const tick = () => {
    if (document.visibilityState !== 'visible') return;
    flush();
    checkVersion();
  };
  setInterval(tick, 20000);
  document.addEventListener('visibilitychange', tick);
  window.addEventListener('online', () => {
    flush();
    pull();
  });
  window.addEventListener('offline', () => {
    status.online = false;
    emit();
  });
}

// ---------------------------------------------------------------- backup

export function exportData() {
  return { app: 'boodschappen', format: 1, exported_at: nowIso(), tables: Object.fromEntries(TABLES.map((t) => [t, state[t]])) };
}

/** Replaces everything on the server with the backup. Needs a connection and an empty queue. */
export async function importData(data) {
  if (!data || data.app !== 'boodschappen' || !data.tables) throw new Error('Dit is geen geldig back-upbestand');
  await flush();
  if (queue.length) throw new Error('Er zijn nog niet-verzonden wijzigingen. Probeer het zo opnieuw.');
  const w = await api('POST', '/api/wipe', { confirm: 'WIS ALLES' });
  if (!w.ok) throw new Error((w.data && w.data.error) || 'Wissen mislukt');
  for (const table of ['items', 'lists', 'recipes', 'prices', 'list_items', 'recipe_ingredients', 'trips', 'settings']) {
    const rows = data.tables[table] || [];
    for (let i = 0; i < rows.length; i += 40) {
      const r = await api('POST', `/api/${table}`, rows.slice(i, i + 40));
      if (!r.ok) throw new Error(`Importeren van ${table} mislukt: ${(r.data && r.data.error) || r.status}`);
    }
  }
  await pull();
}
