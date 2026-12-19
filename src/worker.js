// API for the Boodschappen app (Cloudflare Worker + D1).
// Static files in /public are served by Workers Assets; only /api/* reaches this code.
//
// - Login with one shared household passcode (secret PASSCODE). Session = signed cookie.
// - Generic, whitelisted CRUD per table. Rows have client-generated ids, so writes made
//   offline can be replayed later (upsert / patch / delete are all idempotent).
// - A change counter (meta.version) lets devices check cheaply whether anything changed.

const SESSION_DAYS = 90;
const MAX_BODY_BYTES = 200_000;
const MAX_BULK_ROWS = 40; // D1 free plan: 50 queries per request

const STORES = ['AH', 'Lidl', 'Dirk'];
const UNITS = ['g', 'ml', 'stuk'];
const idSpec = { t: 'id' };
const createdAt = { t: 'text', max: 40 };
const cents = { t: 'int', min: -10_000_000, max: 10_000_000 };

// Column specs. `null: true` = nullable, `def` = default when missing in an upsert.
const TABLES = {
  items: {
    name: { t: 'text', min: 1, max: 120 },
    pack_size: { t: 'num', min: 0.001, max: 1_000_000, null: true },
    pack_unit: { t: 'enum', v: UNITS, null: true },
    pack_name: { t: 'text', min: 1, max: 20, null: true },
    created_at: createdAt,
  },
  prices: {
    item_id: idSpec,
    store: { t: 'enum', v: STORES },
    price_cents: { t: 'int', min: 0, max: 1_000_000 },
    status: { t: 'enum', v: ['confirmed', 'indicative'], def: 'confirmed' },
    is_offer: { t: 'bool', def: 0 },
    valid_to: { t: 'date', null: true },
    observed_on: { t: 'date' },
    note: { t: 'text', max: 300, null: true },
    created_at: createdAt,
  },
  lists: {
    name: { t: 'text', min: 1, max: 120 },
    status: { t: 'enum', v: ['open', 'done'], def: 'open' },
    created_at: createdAt,
  },
  list_items: {
    list_id: idSpec,
    item_id: idSpec,
    qty: { t: 'int', min: 1, max: 99, def: 1 },
    checked: { t: 'bool', def: 0 },
    need_text: { t: 'text', max: 200, null: true },
    created_at: createdAt,
  },
  recipes: {
    name: { t: 'text', min: 1, max: 120 },
    portions: { t: 'int', min: 1, max: 50, def: 2 },
    planned: { t: 'bool', def: 0 },
    created_at: createdAt,
  },
  recipe_ingredients: {
    recipe_id: idSpec,
    item_id: idSpec,
    amount: { t: 'num', min: 0.001, max: 1_000_000 },
    unit: { t: 'enum', v: UNITS },
    pantry: { t: 'bool', def: 0 },
    created_at: createdAt,
  },
  trips: {
    list_id: { t: 'id', null: true },
    finished_at: { t: 'text', max: 40 },
    baseline_cents: cents,
    planned_cents: cents,
    store_switch_cents: cents,
    offer_cents: cents,
    actual_cents: { ...cents, null: true },
    extras_cents: { ...cents, def: 0 },
    deviation_cents: { ...cents, def: 0 },
    saved_cents: cents,
    estimated: { t: 'bool', def: 1 },
    lines_json: { t: 'text', max: 30_000, null: true },
  },
  settings: {
    value: { t: 'text', min: 0, max: 200 },
  },
};
const STATE_ORDER = { items: 'created_at, id', prices: 'created_at, id', lists: 'created_at, id', list_items: 'created_at, id', recipes: 'created_at, id', recipe_ingredients: 'created_at, id', trips: 'finished_at, id', settings: 'id' };

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith('/api/')) {
      return env.ASSETS ? env.ASSETS.fetch(request) : new Response('Niet gevonden', { status: 404 });
    }
    try {
      return await handleApi(request, env, url);
    } catch (e) {
      if (e instanceof HttpError) return json({ error: e.message }, e.status);
      const msg = String((e && e.message) || e);
      if (/FOREIGN KEY|CHECK constraint|NOT NULL constraint/i.test(msg)) return json({ error: 'Ongeldige gegevens' }, 409);
      console.error('API error:', msg);
      return json({ error: 'Serverfout' }, 500);
    }
  },
};

// ---------------------------------------------------------------- routing

async function handleApi(request, env, url) {
  if (!env.PASSCODE) throw new HttpError(503, 'Er is nog geen PASSCODE ingesteld in Cloudflare.');
  const method = request.method;
  const path = url.pathname.replace(/\/+$/, '');

  if (method !== 'GET' && method !== 'HEAD' && request.headers.get('X-BD') !== '1') {
    throw new HttpError(400, 'Ongeldig verzoek');
  }

  if (path === '/api/login' && method === 'POST') return login(request, env, url);
  if (path === '/api/logout' && method === 'POST') {
    return json({ ok: true }, 200, { 'Set-Cookie': cookie('', 0, url) });
  }

  if (!(await isAuthed(request, env))) throw new HttpError(401, 'Niet ingelogd');

  if (path === '/api/version' && method === 'GET') return json({ version: await getVersion(env) });
  if (path === '/api/state' && method === 'GET') return getState(env);
  if (path === '/api/wipe' && method === 'POST') return wipe(request, env);

  const m = /^\/api\/([a-z_]+)(?:\/([A-Za-z0-9_-]{1,64}))?$/.exec(path);
  if (m && TABLES[m[1]]) {
    const table = m[1];
    const id = m[2];
    if (method === 'POST' && !id) return upsert(request, env, table);
    if (method === 'PATCH' && id) return patch(request, env, table, id);
    if (method === 'DELETE' && id) return remove(env, table, id);
  }
  throw new HttpError(404, 'Niet gevonden');
}

// ---------------------------------------------------------------- data endpoints

async function getVersion(env) {
  const row = await env.DB.prepare("SELECT v FROM meta WHERE k = 'version'").first();
  return row ? row.v : 0;
}

async function getState(env) {
  const names = Object.keys(TABLES);
  const stmts = names.map((t) => env.DB.prepare(`SELECT * FROM ${t} ORDER BY ${STATE_ORDER[t]}`));
  stmts.push(env.DB.prepare("SELECT v FROM meta WHERE k = 'version'"));
  const res = await env.DB.batch(stmts);
  const out = { version: res[res.length - 1].results[0].v };
  names.forEach((t, i) => (out[t] = res[i].results));
  return json(out);
}

const bump = (env) => env.DB.prepare("UPDATE meta SET v = v + 1 WHERE k = 'version'");
const readVersion = (env) => env.DB.prepare("SELECT v FROM meta WHERE k = 'version'");

async function finishWrite(env, stmts) {
  const res = await env.DB.batch([...stmts, bump(env), readVersion(env)]);
  return json({ ok: true, version: res[res.length - 1].results[0].v });
}

async function upsert(request, env, table) {
  const body = await readJson(request);
  const rows = Array.isArray(body) ? body : [body];
  if (rows.length === 0 || rows.length > MAX_BULK_ROWS) throw new HttpError(400, `Maximaal ${MAX_BULK_ROWS} rijen per verzoek`);
  const stmts = rows.map((row) => {
    const id = cleanId(row && row.id);
    const clean = cleanRow(table, row, false);
    const cols = Object.keys(clean);
    const sql =
      `INSERT INTO ${table} (id, ${cols.join(', ')}) VALUES (${['?', ...cols.map(() => '?')].join(', ')}) ` +
      `ON CONFLICT(id) DO UPDATE SET ${cols.map((c) => `${c} = excluded.${c}`).join(', ')}`;
    return env.DB.prepare(sql).bind(id, ...cols.map((c) => clean[c]));
  });
  return finishWrite(env, stmts);
}

async function patch(request, env, table, id) {
  const body = await readJson(request);
  const clean = cleanRow(table, body, true);
  const cols = Object.keys(clean);
  if (cols.length === 0) throw new HttpError(400, 'Niets om te wijzigen');
  const sql = `UPDATE ${table} SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`;
  return finishWrite(env, [env.DB.prepare(sql).bind(...cols.map((c) => clean[c]), id)]);
}

async function remove(env, table, id) {
  return finishWrite(env, [env.DB.prepare(`DELETE FROM ${table} WHERE id = ?`).bind(id)]);
}

async function wipe(request, env) {
  const body = await readJson(request);
  if (!body || body.confirm !== 'WIS ALLES') throw new HttpError(400, 'Bevestiging ontbreekt');
  const order = ['trips', 'list_items', 'recipe_ingredients', 'recipes', 'prices', 'lists', 'items', 'settings'];
  return finishWrite(env, order.map((t) => env.DB.prepare(`DELETE FROM ${t}`)));
}

// ---------------------------------------------------------------- validation

function cleanId(v) {
  if (typeof v !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(v)) throw new HttpError(400, 'Ongeldig id');
  return v;
}

function cleanRow(table, row, partial) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) throw new HttpError(400, 'Ongeldige gegevens');
  const spec = TABLES[table];
  const out = {};
  for (const [k, v] of Object.entries(row)) {
    if (k === 'id') continue;
    if (!spec[k]) throw new HttpError(400, `Onbekend veld: ${k}`);
    out[k] = cleanValue(k, spec[k], v);
  }
  if (!partial) {
    for (const [k, s] of Object.entries(spec)) {
      if (k in out) continue;
      if (s.def !== undefined) out[k] = s.def;
      else if (s.null) out[k] = null;
      else throw new HttpError(400, `Veld ontbreekt: ${k}`);
    }
  }
  return out;
}

function cleanValue(key, s, v) {
  if (v === null || v === undefined) {
    if (s.null) return null;
    throw new HttpError(400, `Veld mag niet leeg zijn: ${key}`);
  }
  switch (s.t) {
    case 'id':
      return cleanId(v);
    case 'text': {
      if (typeof v !== 'string') throw new HttpError(400, `Ongeldige tekst: ${key}`);
      const t = v.trim();
      if (t.length < (s.min || 0) || t.length > (s.max || 200)) throw new HttpError(400, `Ongeldige lengte: ${key}`);
      return t;
    }
    case 'date':
      if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) throw new HttpError(400, `Ongeldige datum: ${key}`);
      return v;
    case 'int':
      if (!Number.isInteger(v) || v < s.min || v > s.max) throw new HttpError(400, `Ongeldig getal: ${key}`);
      return v;
    case 'num':
      if (typeof v !== 'number' || !Number.isFinite(v) || v < s.min || v > s.max) throw new HttpError(400, `Ongeldig getal: ${key}`);
      return v;
    case 'bool':
      if (v === true || v === 1) return 1;
      if (v === false || v === 0) return 0;
      throw new HttpError(400, `Ongeldige waarde: ${key}`);
    case 'enum':
      if (!s.v.includes(v)) throw new HttpError(400, `Ongeldige keuze: ${key}`);
      return v;
    default:
      throw new HttpError(500, 'Serverfout');
  }
}

async function readJson(request) {
  const len = Number(request.headers.get('content-length') || 0);
  if (len > MAX_BODY_BYTES) throw new HttpError(413, 'Te groot');
  const text = await request.text();
  if (text.length > MAX_BODY_BYTES) throw new HttpError(413, 'Te groot');
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError(400, 'Ongeldige JSON');
  }
}

// ---------------------------------------------------------------- auth

const enc = new TextEncoder();

async function hmac(keyText, message) {
  const key = await crypto.subtle.importKey('raw', enc.encode(keyText), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(message)));
}

function b64url(bytes) {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function safeEqual(a, b) {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a[i] ^ b[i];
  return r === 0;
}

async function login(request, env, url) {
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  const now = Math.floor(Date.now() / 1000);
  await env.DB.prepare('DELETE FROM login_attempts WHERE at < ?').bind(now - 86400).run();
  const row = await env.DB.prepare('SELECT COUNT(*) AS c FROM login_attempts WHERE ip = ? AND at > ?').bind(ip, now - 900).first();
  if (row && row.c >= 10) throw new HttpError(429, 'Te veel pogingen. Probeer het over een kwartier opnieuw.');

  const body = await readJson(request);
  const given = body && typeof body.passcode === 'string' ? body.passcode : '';
  const ok = safeEqual(await hmac('cmp', given), await hmac('cmp', String(env.PASSCODE)));
  if (!ok) {
    await env.DB.prepare('INSERT INTO login_attempts (ip, at) VALUES (?, ?)').bind(ip, now).run();
    throw new HttpError(401, 'Onjuiste toegangscode');
  }
  await env.DB.prepare('DELETE FROM login_attempts WHERE ip = ?').bind(ip).run();

  const exp = now + SESSION_DAYS * 86400;
  const sig = b64url(await hmac(String(env.PASSCODE), `session:${exp}`));
  return json({ ok: true }, 200, { 'Set-Cookie': cookie(`${exp}.${sig}`, SESSION_DAYS * 86400, url) });
}

async function isAuthed(request, env) {
  const raw = (request.headers.get('Cookie') || '').split(';').map((s) => s.trim()).find((s) => s.startsWith('bd_session='));
  if (!raw) return false;
  const [expText, sig] = raw.slice('bd_session='.length).split('.');
  const exp = Number(expText);
  if (!Number.isInteger(exp) || !sig || exp < Math.floor(Date.now() / 1000)) return false;
  const expected = b64url(await hmac(String(env.PASSCODE), `session:${exp}`));
  return safeEqual(enc.encode(sig), enc.encode(expected));
}

function cookie(value, maxAge, url) {
  const secure = url.protocol === 'https:' ? '; Secure' : '';
  return `bd_session=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure}`;
}

// ---------------------------------------------------------------- helpers

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...headers,
    },
  });
}
