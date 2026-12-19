// Savings and store-split logic. Pure functions, no browser or server APIs,
// so the same file runs in the app and in the tests. All money is in integer cents.
//
// Rules (see CLAUDE.md):
// - Baseline = regular AH price of the same item at the time of the list.
// - Only CONFIRMED prices count. Indicative prices are shown as hints, never counted.
// - Total saved = store-switch savings + offer savings (+ deviation when the real receipt differs from the plan).

export const STORES = ['AH', 'Lidl', 'Dirk'];
export const HOME = 'AH';
export const DEFAULT_TRIP_THRESHOLD_CENTS = 200;

// ---------- money helpers ----------

/** "1,49" / "1.49" / "€ 1,5" / "2" -> cents. Returns null for empty or invalid input. */
export function parseCents(text) {
  if (text === null || text === undefined) return null;
  const s = String(text).replace(/€/g, '').replace(/\s/g, '');
  if (s === '') return null;
  const m = /^(\d{1,6})(?:[.,](\d{1,2}))?$/.exec(s);
  if (!m) return null;
  const euros = parseInt(m[1], 10);
  const frac = m[2] === undefined ? 0 : parseInt(m[2].padEnd(2, '0'), 10);
  return euros * 100 + frac;
}

export function formatEuro(cents) {
  if (cents === null || cents === undefined || Number.isNaN(cents)) return '';
  const sign = cents < 0 ? '-' : '';
  const abs = Math.abs(cents);
  const euros = Math.floor(abs / 100);
  const rest = String(abs % 100).padStart(2, '0');
  return `${sign}€\u00a0${euros},${rest}`;
}

export function centsToInput(cents) {
  if (cents === null || cents === undefined) return '';
  return `${Math.floor(cents / 100)},${String(cents % 100).padStart(2, '0')}`;
}

// ---------- price lookup ----------

function newestFirst(a, b) {
  if (a.observed_on !== b.observed_on) return a.observed_on > b.observed_on ? -1 : 1;
  if (a.created_at !== b.created_at) return a.created_at > b.created_at ? -1 : 1;
  return 0;
}

/** Newest regular (non-offer) price row of an item at a store. */
export function latestRegular(prices, itemId, store, { confirmedOnly = true } = {}) {
  const rows = prices
    .filter((p) => p.item_id === itemId && p.store === store && !p.is_offer && (!confirmedOnly || p.status === 'confirmed'))
    .sort(newestFirst);
  return rows[0] || null;
}

/** Newest confirmed offer row that is still valid on `today` (YYYY-MM-DD). Needs a valid_to date. */
export function validOffer(prices, itemId, store, today) {
  const rows = prices
    .filter((p) => p.item_id === itemId && p.store === store && p.is_offer && p.status === 'confirmed' && p.valid_to && p.valid_to >= today)
    .sort(newestFirst);
  return rows[0] || null;
}

/** For one item: best usable (confirmed) option per store. */
export function optionsFor(prices, itemId, today) {
  const out = [];
  for (const store of STORES) {
    const reg = latestRegular(prices, itemId, store);
    const off = validOffer(prices, itemId, store, today);
    let best = null;
    if (reg) best = { store, price: reg.price_cents, kind: 'regular', regular: reg.price_cents };
    if (off && (!best || off.price_cents < best.price)) {
      best = { store, price: off.price_cents, kind: 'offer', regular: reg ? reg.price_cents : null, valid_to: off.valid_to };
    }
    if (best) out.push(best);
  }
  return out;
}

/** Unconfirmed prices at stores where we have no confirmed regular price. Shown as hints only. */
export function indicativeHints(prices, itemId) {
  const out = [];
  for (const store of STORES) {
    if (latestRegular(prices, itemId, store)) continue;
    const row = latestRegular(prices, itemId, store, { confirmedOnly: false });
    if (row && row.status === 'indicative') out.push({ store, price: row.price_cents });
  }
  return out;
}

function pickCheapest(options, allowed) {
  const c = options.filter((o) => allowed.has(o.store));
  c.sort(
    (a, b) =>
      a.price - b.price ||
      (a.store === HOME ? -1 : 0) - (b.store === HOME ? -1 : 0) ||
      STORES.indexOf(a.store) - STORES.indexOf(b.store),
  );
  return c[0] || null;
}

// ---------- store split ----------

/**
 * @param {{items:Array, prices:Array, lines:Array<{id,item_id,qty,checked}>, today:string, thresholdCents?:number}} input
 */
export function planList({ items, prices, lines, today, thresholdCents = DEFAULT_TRIP_THRESHOLD_CENTS }) {
  const itemById = new Map(items.map((i) => [i.id, i]));
  const prepared = lines.map((line) => ({
    line,
    name: (itemById.get(line.item_id) || { name: '?' }).name,
    qty: line.qty,
    opts: optionsFor(prices, line.item_id, today),
    hints: indicativeHints(prices, line.item_id),
  }));

  const costWith = (allowed) => {
    let sum = 0;
    for (const p of prepared) {
      if (p.opts.length === 0) continue; // no confirmed price anywhere: not part of the calculation
      const c = pickCheapest(p.opts, allowed);
      if (!c) return Infinity; // this item can only be bought at a store that is not allowed
      sum += c.price * p.qty;
    }
    return sum;
  };

  // Worth-the-trip: drop the non-home store whose extra saving is smallest, while it is below the threshold.
  const allowed = new Set(STORES);
  const dropped = [];
  for (;;) {
    const base = costWith(allowed);
    const used = new Set();
    for (const p of prepared) {
      const c = pickCheapest(p.opts, allowed);
      if (c) used.add(c.store);
    }
    let worst = null;
    for (const store of used) {
      if (store === HOME) continue;
      const without = new Set(allowed);
      without.delete(store);
      const extra = costWith(without) - base;
      if (Number.isFinite(extra) && extra < thresholdCents && (!worst || extra < worst.extra)) worst = { store, extra };
    }
    if (!worst) break;
    allowed.delete(worst.store);
    dropped.push({ store: worst.store, extraCents: worst.extra });
  }

  const planLines = prepared.map((p) => {
    const base = { line_id: p.line.id, item_id: p.line.item_id, name: p.name, qty: p.qty, checked: !!p.line.checked, hints: p.hints };
    const c = pickCheapest(p.opts, allowed);
    if (!c) return { ...base, status: 'noprice' };
    const ahRegular = latestRegular(prices, p.line.item_id, HOME);
    const baselineUnit = ahRegular ? ahRegular.price_cents : c.price; // no AH price: baseline = what we pay (no invented saving)
    const storeRegular = c.kind === 'offer' ? (c.regular !== null ? c.regular : baselineUnit) : c.price;
    const cheaperHints = p.hints.filter((h) => h.price < c.price);
    return {
      ...base,
      status: 'ok',
      store: c.store,
      unitCents: c.price,
      kind: c.kind,
      validTo: c.valid_to || null,
      totalCents: c.price * p.qty,
      baselineCents: baselineUnit * p.qty,
      hasBaseline: !!ahRegular,
      storeSwitchCents: (baselineUnit - storeRegular) * p.qty,
      offerCents: (storeRegular - c.price) * p.qty,
      hints: cheaperHints,
    };
  });

  return { lines: planLines, dropped, ...sumLines(planLines) };
}

/** Totals over (a subset of) plan lines. */
export function sumLines(planLines) {
  const ok = planLines.filter((l) => l.status === 'ok');
  const sum = (f) => ok.reduce((a, l) => a + f(l), 0);
  const byStore = {};
  for (const l of ok) {
    byStore[l.store] = byStore[l.store] || { store: l.store, lines: [], totalCents: 0 };
    byStore[l.store].lines.push(l);
    byStore[l.store].totalCents += l.totalCents;
  }
  return {
    baselineCents: sum((l) => l.baselineCents),
    plannedCents: sum((l) => l.totalCents),
    storeSwitchCents: sum((l) => l.storeSwitchCents),
    offerCents: sum((l) => l.offerCents),
    byStore,
    noPrice: planLines.filter((l) => l.status === 'noprice'),
  };
}

// ---------- savings per trip and in total ----------

/**
 * Snapshot of one finished shopping trip.
 * actual = { actualCents, extrasCents } from the receipt (extras = things bought that were not on the list).
 * Without an actual receipt total the numbers are estimates based on the plan.
 */
export function tripSavings(totals, actual) {
  const { baselineCents, plannedCents, storeSwitchCents, offerCents } = totals;
  if (actual && Number.isInteger(actual.actualCents)) {
    const spent = actual.actualCents - (actual.extrasCents || 0);
    return {
      baseline_cents: baselineCents,
      planned_cents: plannedCents,
      store_switch_cents: storeSwitchCents,
      offer_cents: offerCents,
      actual_cents: actual.actualCents,
      extras_cents: actual.extrasCents || 0,
      deviation_cents: plannedCents - spent,
      saved_cents: baselineCents - spent,
      estimated: 0,
    };
  }
  return {
    baseline_cents: baselineCents,
    planned_cents: plannedCents,
    store_switch_cents: storeSwitchCents,
    offer_cents: offerCents,
    actual_cents: null,
    extras_cents: 0,
    deviation_cents: 0,
    saved_cents: baselineCents - plannedCents,
    estimated: 1,
  };
}

export function cumulative(trips) {
  const sum = (k) => trips.reduce((a, t) => a + (t[k] || 0), 0);
  const dates = trips.map((t) => t.finished_at).filter(Boolean).sort();
  return {
    count: trips.length,
    since: dates[0] || null,
    savedCents: sum('saved_cents'),
    baselineCents: sum('baseline_cents'),
    storeSwitchCents: sum('store_switch_cents'),
    offerCents: sum('offer_cents'),
    deviationCents: sum('deviation_cents'),
    estimatedCount: trips.filter((t) => t.estimated).length,
  };
}

/** Newest offer row of an item at a store, expired or not (for showing in the price editor). */
export function latestOfferRow(prices, itemId, store) {
  const rows = prices.filter((p) => p.item_id === itemId && p.store === store && p.is_offer).sort(newestFirst);
  return rows[0] || null;
}

// ---------- recipes ----------
// Amounts are stored in base units: g, ml or stuk. The app converts kg and l when you type or show them.

export const INPUT_UNITS = { g: ['g', 1], kg: ['g', 1000], ml: ['ml', 1], l: ['ml', 1000], stuk: ['stuk', 1] };

/** 1,5 kg -> { amount: 1500, unit: 'g' }. Returns null for an unknown unit or a number that is not > 0. */
export function toBase(amount, inputUnit) {
  const u = INPUT_UNITS[inputUnit];
  const a = Number(amount);
  if (!u || !Number.isFinite(a) || a <= 0) return null;
  return { amount: Math.round(a * u[1] * 1000) / 1000, unit: u[0] };
}

const nl = (n) => String(Math.round(n * 10) / 10).replace('.', ',');

/** 1500 g -> "1,5 kg", 600 g -> "600 g", 2 stuk -> "2 stuk". */
export function formatAmount(amount, unit) {
  if (unit === 'g' && amount >= 1000) return `${nl(amount / 1000)} kg`;
  if (unit === 'ml' && amount >= 1000) return `${nl(amount / 1000)} l`;
  return `${nl(amount)} ${unit}`;
}

/** Sum the needs per product, skipping pantry ingredients. Returns Map(item_id -> { g?: n, ml?: n, stuk?: n }). */
export function mergeNeeds(ingredients) {
  const out = new Map();
  for (const ing of ingredients) {
    if (ing.pantry) continue;
    const m = out.get(ing.item_id) || {};
    m[ing.unit] = (m[ing.unit] || 0) + ing.amount;
    out.set(ing.item_id, m);
  }
  return out;
}

/**
 * How many packs of a product cover the needs.
 * Only when the product has a pack size in the same unit and the need uses one unit; otherwise
 * we do NOT guess: qty = 1 and the amount is shown as text (exact = false).
 */
export function packsFor(item, totals) {
  const units = Object.keys(totals);
  const needText = units.map((u) => formatAmount(totals[u], u)).join(' + ');
  if (item && item.pack_size > 0 && units.length === 1 && units[0] === item.pack_unit) {
    const packs = Math.max(1, Math.ceil(totals[units[0]] / item.pack_size - 1e-9));
    return { qty: Math.min(99, packs), needText, exact: true };
  }
  return { qty: 1, needText, exact: false };
}

/** Lines to add to the shopping list for the planned recipes: one per product. */
export function planToList(plannedRecipeIds, ingredients, items) {
  const wanted = new Set(plannedRecipeIds);
  const needs = mergeNeeds(ingredients.filter((i) => wanted.has(i.recipe_id)));
  const out = [];
  for (const [itemId, totals] of needs) {
    const item = items.find((i) => i.id === itemId);
    if (!item) continue;
    out.push({ item_id: itemId, name: item.name, ...packsFor(item, totals) });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Rough cost of one recipe: for each non-pantry ingredient, the cheapest confirmed price per pack,
 * pro rata for the amount used (needs a pack size in the same unit). Ingredients we cannot price are
 * listed in `missing` and not counted. This is an estimate, not what you pay at the till.
 */
export function recipeCost(recipe, ingredients, items, prices, today) {
  let total = 0;
  const missing = [];
  let pantry = 0;
  for (const ing of ingredients.filter((i) => i.recipe_id === recipe.id)) {
    if (ing.pantry) { pantry++; continue; }
    const item = items.find((i) => i.id === ing.item_id);
    const opts = optionsFor(prices, ing.item_id, today);
    if (!item || !opts.length || !(item.pack_size > 0) || item.pack_unit !== ing.unit) {
      missing.push(item ? item.name : '?');
      continue;
    }
    const cheapest = Math.min(...opts.map((o) => o.price));
    total += (cheapest * ing.amount) / item.pack_size;
  }
  const totalCents = Math.round(total);
  return { totalCents, perPortionCents: Math.round(total / recipe.portions), missing, pantry };
}
