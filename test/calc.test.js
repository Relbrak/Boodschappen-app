import test from 'node:test';
import assert from 'node:assert/strict';
import { planList, tripSavings, cumulative, parseCents, formatEuro, sumLines } from '../public/calc.js';

// Hand-calculated example (cents). Today = 2026-12-19.
const items = [
  { id: 'melk', name: 'Halfvolle melk' },
  { id: 'kaas', name: 'Kaas' },
  { id: 'pasta', name: 'Pasta' },
  { id: 'koffie', name: 'Koffie' },
  { id: 'pinda', name: 'Pindakaas' },
];
let n = 0;
const P = (item_id, store, price_cents, extra = {}) => ({
  id: `p${++n}`, item_id, store, price_cents, status: 'confirmed', is_offer: 0, valid_to: null,
  observed_on: '2026-12-01', created_at: `2026-12-01T00:00:${String(n).padStart(2, '0')}Z`, ...extra,
});
const prices = [
  P('melk', 'AH', 129), P('melk', 'Lidl', 99), P('melk', 'Dirk', 109),
  P('kaas', 'AH', 499), P('kaas', 'AH', 349, { is_offer: 1, valid_to: '2026-12-20' }), P('kaas', 'Lidl', 449),
  P('pasta', 'AH', 159), P('pasta', 'Dirk', 139), P('pasta', 'Lidl', 99, { status: 'indicative' }),
  P('koffie', 'AH', 899),
  P('pinda', 'AH', 329), P('pinda', 'Lidl', 199, { status: 'indicative' }),
];
const lines = [
  { id: 'l1', item_id: 'melk', qty: 2, checked: 0 },
  { id: 'l2', item_id: 'kaas', qty: 1, checked: 0 },
  { id: 'l3', item_id: 'pasta', qty: 3, checked: 0 },
  { id: 'l4', item_id: 'koffie', qty: 1, checked: 0 },
  { id: 'l5', item_id: 'pinda', qty: 2, checked: 0 },
];
const plan = (thresholdCents, today = '2026-12-19', extraPrices = [], extraLines = [], extraItems = []) =>
  planList({ items: [...items, ...extraItems], prices: [...prices, ...extraPrices], lines: [...lines, ...extraLines], today, thresholdCents });
const byName = (p, name) => p.lines.find((l) => l.name === name);

test('threshold 0: cheapest store per item, hand-calculated totals', () => {
  const p = plan(0);
  assert.equal(p.baselineCents, 258 + 499 + 477 + 899 + 658); // 2791
  assert.equal(p.plannedCents, 198 + 349 + 417 + 899 + 658); // 2521
  assert.equal(p.storeSwitchCents, 60 + 60); // melk at Lidl, pasta at Dirk
  assert.equal(p.offerCents, 150); // kaas offer at AH
  assert.equal(p.baselineCents - p.plannedCents, p.storeSwitchCents + p.offerCents);
  assert.equal(byName(p, 'Halfvolle melk').store, 'Lidl');
  assert.equal(byName(p, 'Kaas').store, 'AH');
  assert.equal(byName(p, 'Kaas').kind, 'offer');
  assert.equal(byName(p, 'Pasta').store, 'Dirk');
  assert.deepEqual(p.dropped, []);
});

test('indicative prices are never counted, only shown as hints', () => {
  const p = plan(0);
  const pinda = byName(p, 'Pindakaas');
  assert.equal(pinda.store, 'AH');
  assert.equal(pinda.unitCents, 329);
  assert.deepEqual(pinda.hints, [{ store: 'Lidl', price: 199 }]);
  const pasta = byName(p, 'Pasta');
  assert.equal(pasta.store, 'Dirk'); // indicative Lidl 99 is cheaper but not counted
  assert.equal(pasta.hints.length, 1);
  assert.equal(pasta.hints[0].price, 99);
});

test('worth-the-trip 200: Lidl (extra 20) and then Dirk (extra 100) are dropped', () => {
  const p = plan(200);
  assert.deepEqual(p.dropped.map((d) => [d.store, d.extraCents]), [['Lidl', 20], ['Dirk', 100]]);
  assert.equal(p.plannedCents, 258 + 349 + 477 + 899 + 658); // 2641, everything at AH
  assert.equal(p.baselineCents - p.plannedCents, 150); // only the AH offer remains
  assert.equal(p.storeSwitchCents, 0);
});

test('worth-the-trip 50: only Lidl dropped, Dirk stays', () => {
  const p = plan(50);
  assert.deepEqual(p.dropped.map((d) => d.store), ['Lidl']);
  assert.equal(p.plannedCents, 218 + 349 + 417 + 899 + 658); // 2541
  assert.equal(byName(p, 'Halfvolle melk').store, 'Dirk');
  assert.equal(p.baselineCents - p.plannedCents, 250);
});

test('a store is kept when an item can only be bought there', () => {
  const p = plan(10_000, '2026-12-19', [P('x', 'Lidl', 100)], [{ id: 'l6', item_id: 'x', qty: 1, checked: 0 }], [{ id: 'x', name: 'Alleen Lidl' }]);
  assert.equal(byName(p, 'Alleen Lidl').store, 'Lidl');
  assert.ok(!p.dropped.some((d) => d.store === 'Lidl'));
});

test('expired offer is ignored', () => {
  const p = plan(0, '2026-12-21');
  const kaas = byName(p, 'Kaas');
  assert.equal(kaas.store, 'Lidl'); // AH offer expired, AH regular 499 > Lidl 449
  assert.equal(kaas.unitCents, 449);
  assert.equal(kaas.kind, 'regular');
  assert.equal(kaas.storeSwitchCents, 50);
  assert.equal(kaas.offerCents, 0);
});

test('item without AH price: baseline equals what we pay, so no invented saving', () => {
  const p = plan(0, '2026-12-19', [P('y', 'Lidl', 100)], [{ id: 'l7', item_id: 'y', qty: 2, checked: 0 }], [{ id: 'y', name: 'Zonder AH' }]);
  const l = byName(p, 'Zonder AH');
  assert.equal(l.baselineCents, 200);
  assert.equal(l.totalCents, 200);
  assert.equal(l.storeSwitchCents + l.offerCents, 0);
  assert.equal(l.hasBaseline, false);
});

test('offer at a store without known regular price counts as offer saving against AH regular', () => {
  const p = plan(0, '2026-12-19', [P('z', 'AH', 300), P('z', 'Dirk', 199, { is_offer: 1, valid_to: '2026-12-20' })], [{ id: 'l8', item_id: 'z', qty: 1, checked: 0 }], [{ id: 'z', name: 'Dirk aanbieding' }]);
  const l = byName(p, 'Dirk aanbieding');
  assert.equal(l.store, 'Dirk');
  assert.equal(l.offerCents, 101);
  assert.equal(l.storeSwitchCents, 0);
});

test('item with no confirmed price is reported and left out of the totals', () => {
  const p = plan(0, '2026-12-19', [P('w', 'Lidl', 100, { status: 'indicative' })], [{ id: 'l9', item_id: 'w', qty: 1, checked: 0 }], [{ id: 'w', name: 'Alleen indicatief' }]);
  assert.equal(byName(p, 'Alleen indicatief').status, 'noprice');
  assert.equal(p.noPrice.length, 1);
  assert.equal(p.plannedCents, 2521);
});

test('tie goes to AH', () => {
  const p = plan(0, '2026-12-19', [P('t', 'AH', 100), P('t', 'Lidl', 100)], [{ id: 'l10', item_id: 't', qty: 1, checked: 0 }], [{ id: 't', name: 'Gelijk' }]);
  assert.equal(byName(p, 'Gelijk').store, 'AH');
});

test('trip with receipt: saved = baseline - (actual - extras), deviation explains the gap to the plan', () => {
  const p = plan(0);
  const s = tripSavings(p, { actualCents: 2600, extrasCents: 100 });
  assert.equal(s.saved_cents, 2791 - 2500); // 291
  assert.equal(s.deviation_cents, 2521 - 2500); // 21
  assert.equal(s.store_switch_cents + s.offer_cents + s.deviation_cents, s.saved_cents); // 120 + 150 + 21
  assert.equal(s.estimated, 0);
});

test('trip without receipt is an estimate based on the plan', () => {
  const s = tripSavings(plan(0), null);
  assert.equal(s.saved_cents, 270);
  assert.equal(s.estimated, 1);
  assert.equal(s.actual_cents, null);
});

test('only bought (checked) lines can be summed', () => {
  const p = plan(0);
  const bought = p.lines.filter((l) => ['Halfvolle melk', 'Kaas'].includes(l.name));
  const t = sumLines(bought);
  assert.equal(t.baselineCents, 258 + 499);
  assert.equal(t.plannedCents, 198 + 349);
});

test('cumulative totals', () => {
  const trips = [
    { finished_at: '2026-12-19', saved_cents: 270, baseline_cents: 2791, store_switch_cents: 120, offer_cents: 150, deviation_cents: 0, estimated: 1 },
    { finished_at: '2026-12-26', saved_cents: 100, baseline_cents: 2000, store_switch_cents: 50, offer_cents: 40, deviation_cents: 10, estimated: 0 },
  ];
  const c = cumulative(trips);
  assert.equal(c.savedCents, 370);
  assert.equal(c.count, 2);
  assert.equal(c.since, '2026-12-19');
  assert.equal(c.estimatedCount, 1);
});

test('parseCents and formatEuro', () => {
  assert.equal(parseCents('1,49'), 149);
  assert.equal(parseCents('1.49'), 149);
  assert.equal(parseCents('€ 2'), 200);
  assert.equal(parseCents('0,5'), 50);
  assert.equal(parseCents('1,005'), null);
  assert.equal(parseCents('abc'), null);
  assert.equal(parseCents(''), null);
  assert.equal(parseCents('12.345,00'), null);
  assert.equal(formatEuro(149), '€\u00a01,49');
  assert.equal(formatEuro(-5), '-€\u00a00,05');
  assert.equal(formatEuro(100000), '€\u00a01000,00');
});

// ---------- recipes ----------
import { toBase, formatAmount, mergeNeeds, packsFor, planToList, recipeCost } from '../public/calc.js';

test('toBase converts kg and l, rejects bad input', () => {
  assert.deepEqual(toBase(1.5, 'kg'), { amount: 1500, unit: 'g' });
  assert.deepEqual(toBase(0.25, 'l'), { amount: 250, unit: 'ml' });
  assert.deepEqual(toBase(2, 'stuk'), { amount: 2, unit: 'stuk' });
  assert.equal(toBase(0, 'g'), null);
  assert.equal(toBase(5, 'el'), null);
});

test('formatAmount switches to kg/l from 1000', () => {
  assert.equal(formatAmount(600, 'g'), '600 g');
  assert.equal(formatAmount(1500, 'g'), '1,5 kg');
  assert.equal(formatAmount(1000, 'ml'), '1 l');
  assert.equal(formatAmount(2, 'stuk'), '2 stuk');
});

const rItems = [
  { id: 'kip', name: 'Kipfilet', pack_size: 500, pack_unit: 'g' },
  { id: 'ui', name: 'Ui', pack_size: null, pack_unit: null },
  { id: 'zout', name: 'Zout', pack_size: 500, pack_unit: 'g' },
  { id: 'brocc', name: 'Broccoli', pack_size: 500, pack_unit: 'g' },
];
const ing = (recipe_id, item_id, amount, unit, pantry = 0) => ({ recipe_id, item_id, amount, unit, pantry });
const rIngs = [
  ing('A', 'kip', 300, 'g'), ing('A', 'zout', 5, 'g', 1), ing('A', 'ui', 2, 'stuk'), ing('A', 'brocc', 200, 'g'),
  ing('B', 'kip', 300, 'g'), ing('B', 'ui', 1, 'stuk'),
];

test('mergeNeeds sums per product and skips pantry', () => {
  const m = mergeNeeds(rIngs.filter((i) => i.recipe_id === 'A' || i.recipe_id === 'B'));
  assert.deepEqual(m.get('kip'), { g: 600 });
  assert.deepEqual(m.get('ui'), { stuk: 3 });
  assert.equal(m.has('zout'), false);
});

test('packsFor rounds up whole packs and never guesses', () => {
  const kip = rItems[0];
  assert.equal(packsFor(kip, { g: 600 }).qty, 2);
  assert.equal(packsFor(kip, { g: 500 }).qty, 1);
  assert.equal(packsFor(kip, { g: 501 }).qty, 2);
  assert.equal(packsFor(kip, { g: 1000 }).qty, 2);
  assert.equal(packsFor(kip, { g: 600 }).exact, true);
  const ui = packsFor(rItems[1], { stuk: 3 });
  assert.deepEqual([ui.qty, ui.exact, ui.needText], [1, false, '3 stuk']); // no pack size: text only
  const wrongUnit = packsFor(kip, { stuk: 2 });
  assert.deepEqual([wrongUnit.qty, wrongUnit.exact], [1, false]);
  const mixed = packsFor(kip, { g: 100, stuk: 1 });
  assert.deepEqual([mixed.qty, mixed.exact, mixed.needText], [1, false, '100 g + 1 stuk']);
});

test('planToList merges the planned recipes only', () => {
  const lines = planToList(['A', 'B'], rIngs, rItems);
  assert.deepEqual(lines.map((l) => [l.name, l.qty, l.needText]), [
    ['Broccoli', 1, '200 g'], ['Kipfilet', 2, '600 g'], ['Ui', 1, '3 stuk'],
  ]);
  assert.deepEqual(planToList(['B'], rIngs, rItems).map((l) => [l.name, l.qty]), [['Kipfilet', 1], ['Ui', 1]]);
});

test('recipeCost is pro rata on the cheapest confirmed price, skips pantry and unpriced', () => {
  const pr = [
    P('kip', 'AH', 500), P('kip', 'Lidl', 350), P('kip', 'Dirk', 300, { status: 'indicative' }),
    P('brocc', 'AH', 115),
    P('zout', 'AH', 100),
  ];
  const recipe = { id: 'A', portions: 2 };
  const c = recipeCost(recipe, rIngs, rItems, pr, '2026-12-19');
  // kip 300/500*350 = 210; broccoli 200/500*115 = 46; ui has no pack size -> missing; zout is pantry
  assert.equal(c.totalCents, 256);
  assert.equal(c.perPortionCents, 128);
  assert.deepEqual(c.missing, ['Ui']);
  assert.equal(c.pantry, 1);
});
