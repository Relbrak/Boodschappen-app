import {
  STORES, HOME, DEFAULT_TRIP_THRESHOLD_CENTS,
  parseCents, formatEuro, centsToInput,
  latestRegular, latestOfferRow, planList, sumLines, tripSavings, cumulative,
  INPUT_UNITS, toBase, formatAmount, planToList, recipeCost,
} from './calc.js';
import * as S from './sync.js';

const root = document.getElementById('app');
const toastEl = document.getElementById('toast');
const ui = { tab: 'lijst', storeTab: null, open: new Set(), filter: '' };
const TABS = [['lijst', 'Lijst'], ['recepten', 'Recepten'], ['winkel', 'Winkel'], ['prijzen', 'Prijzen'], ['besparing', 'Besparing']];
const ICONS = {
  lijst: ['M8 6h12M8 12h12M8 18h12M4 6h.01M4 12h.01M4 18h.01'],
  recepten: ['M4 19.5V5a2 2 0 0 1 2-2h13v15H6a2 2 0 0 0-2 2zm0 0A2 2 0 0 0 6 21h13'],
  winkel: ['M3 4h2l2.4 11h10.2l2-8H6.2', 'M9 20h.01M17 20h.01'],
  prijzen: ['M3 12V4h8l10 10-8 8L3 12z', 'M7.5 8h.01'],
  besparing: ['M4 19V5M4 19h16M8 16v-5M12 16V8M16 16v-3'],
};

// ---------------------------------------------------------------- small helpers

/** Build a DOM element. Text is always inserted as text, never as HTML. */
function h(tag, props, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'text') el.textContent = v;
    else if (k === 'value') el.value = v;
    else if (k === 'checked') el.checked = !!v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2).toLowerCase(), v);
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat()) {
    if (kid === null || kid === undefined || kid === false) continue;
    el.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  }
  return el;
}
const svgEl = (tag, attrs) => {
  const el = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [k, v] of Object.entries(attrs || {})) el.setAttribute(k, v);
  return el;
};

let toastTimer;
function toast(msg, action) {
  toastEl.replaceChildren(h('span', { text: msg }));
  if (action) {
    toastEl.append(h('button', { type: 'button', class: 'toast-action', text: action.label, onClick: () => { toastEl.classList.remove('show'); action.fn(); } }));
  }
  toastEl.classList.toggle('has-action', !!action);
  toastEl.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.remove('show'), action ? 7000 : 3500);
}

/** "2 tros bananen" when the product has a pack name, else "2× kipfilet" / "kipfilet". */
function lineLabel(l) {
  const item = st().items.find((i) => i.id === l.item_id);
  if (item && item.pack_name) return `${l.qty} ${item.pack_name} ${l.name}`;
  return `${l.qty > 1 ? `${l.qty}× ` : ''}${l.name}`;
}

const field = (label, input, cls = '') => h('label', { class: `field ${cls}` }, h('span', { text: label }), input);

const dateNl = (iso) => {
  const [y, m, d] = iso.slice(0, 10).split('-').map(Number);
  return new Date(y, m - 1, d).toLocaleDateString('nl-NL', { day: 'numeric', month: 'short' });
};
const localDate = (iso) => new Date(iso).toLocaleDateString('sv-SE');
function endOfWeek(s) {
  const [y, m, d] = s.split('-').map(Number);
  const dt = new Date(y, m - 1, d);
  dt.setDate(dt.getDate() + ((7 - dt.getDay()) % 7));
  return dt.toLocaleDateString('sv-SE');
}
const byCreated = (a, b) => (a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : 0);
const euroOrDash = (c) => (c === null || c === undefined ? '-' : formatEuro(c));

// ---------------------------------------------------------------- data helpers

const st = () => S.getState();
const currentList = () => st().lists.filter((l) => l.status === 'open').sort((a, b) => (a.created_at < b.created_at ? 1 : -1))[0] || null;
const listLines = (list) => (list ? st().list_items.filter((li) => li.list_id === list.id).sort(byCreated) : []);

function threshold() {
  const s = st().settings.find((x) => x.id === 'trip_threshold_cents');
  const n = s ? parseInt(s.value, 10) : NaN;
  return Number.isFinite(n) && n >= 0 ? n : DEFAULT_TRIP_THRESHOLD_CENTS;
}

function computePlan(list) {
  const s = st();
  return planList({ items: s.items, prices: s.prices, lines: listLines(list), today: S.todayStr(), thresholdCents: threshold() });
}

function hasAnyConfirmedPrice(itemId) {
  return STORES.some((store) => latestRegular(st().prices, itemId, store));
}

function findOrCreateItem(rawName) {
  const name = rawName.trim().replace(/\s+/g, ' ');
  if (!name) return null;
  let item = st().items.find((i) => i.name.toLowerCase() === name.toLowerCase());
  if (!item) {
    item = { id: S.uid(), name, created_at: S.nowIso() };
    S.upsert('items', item);
  }
  return item;
}

function addToList(rawName, qty, needText = null) {
  const item = findOrCreateItem(rawName);
  if (!item) return null;
  let list = currentList();
  if (!list) {
    list = { id: S.uid(), name: `Lijst ${dateNl(S.todayStr())}`, status: 'open', created_at: S.nowIso() };
    S.upsert('lists', list);
  }
  const existing = st().list_items.find((li) => li.list_id === list.id && li.item_id === item.id);
  if (existing) {
    const p = { qty: Math.min(99, existing.qty + qty) };
    if (needText) p.need_text = existing.need_text ? `${existing.need_text}; ${needText}`.slice(0, 200) : needText;
    S.patch('list_items', existing.id, p);
  } else {
    S.upsert('list_items', { id: S.uid(), list_id: list.id, item_id: item.id, qty, checked: 0, need_text: needText, created_at: S.nowIso() });
  }
  return item;
}

function removeLine(li, item) {
  const copy = { ...li };
  S.remove('list_items', li.id);
  toast(`${item.name} verwijderd`, { label: 'Ongedaan maken', fn: () => { S.upsert('list_items', copy); render(true); } });
  render(true);
}

function savePrice(itemId, store, isOffer, cents, validTo) {
  const today = S.todayStr();
  const rows = st().prices
    .filter((p) => p.item_id === itemId && p.store === store && !!p.is_offer === isOffer && p.status === 'confirmed')
    .sort((a, b) => (a.observed_on !== b.observed_on ? (a.observed_on < b.observed_on ? 1 : -1) : a.created_at < b.created_at ? 1 : -1));
  const latest = rows[0];
  if (cents === null) {
    if (latest) S.remove('prices', latest.id);
    return;
  }
  if (isOffer && !validTo) validTo = endOfWeek(today);
  if (latest && latest.price_cents === cents && (!isOffer || latest.valid_to === validTo)) return;
  if (latest && latest.observed_on === today) {
    S.patch('prices', latest.id, { price_cents: cents, valid_to: isOffer ? validTo : null });
  } else {
    S.upsert('prices', {
      id: S.uid(), item_id: itemId, store, price_cents: cents, status: 'confirmed', is_offer: isOffer ? 1 : 0,
      valid_to: isOffer ? validTo : null, observed_on: today, note: null, created_at: S.nowIso(),
    });
  }
}

// ---------------------------------------------------------------- rendering shell

let dirty = false;
// True while the person is filling in something: no background refresh then, or half-typed fields would be wiped.
const isTyping = () => {
  const a = document.activeElement;
  if (!a || !root.contains(a)) return false;
  if (a.closest('form')) return true;
  return a.tagName === 'SELECT' || (a.tagName === 'INPUT' && !['checkbox', 'button', 'submit', 'file'].includes(a.type));
};

function render(force = false) {
  if (!force && isTyping()) {
    dirty = true;
    return;
  }
  dirty = false;
  const a = document.activeElement;
  const keep = a && a.id && root.contains(a) ? { id: a.id, s: a.selectionStart, e: a.selectionEnd } : null;
  const scrollY = window.scrollY;

  const status = S.status;
  let view;
  if (status.authed === false) view = loginScreen();
  else if (status.authed === null && !S.hasCache) view = h('main', { class: 'center' }, h('p', { text: status.error || 'Laden…' }));
  else view = appShell();
  root.replaceChildren(view);

  if (keep) {
    const el = document.getElementById(keep.id);
    if (el) {
      el.focus();
      try {
        if (keep.s !== null) el.setSelectionRange(keep.s, keep.e);
      } catch {
        /* not a text input */
      }
    }
  }
  window.scrollTo(0, scrollY);
}

function appShell() {
  const status = S.status;
  // A small floating pill: it never pushes the page down.
  let pill = null;
  if (!status.online) pill = h('div', { class: 'status-pill warn', role: 'status', text: `Offline${status.pending ? ` · ${status.pending} wachtend` : ''}` });
  else if (status.error) pill = h('div', { class: 'status-pill warn', role: 'status', text: status.error });
  else if (status.pending) pill = h('div', { class: 'status-pill', role: 'status', text: 'Synchroniseren…' });

  const screens = { lijst: screenList, recepten: screenRecipes, winkel: screenShop, prijzen: screenPrices, besparing: screenSavings };
  return h('div', { class: 'shell' },
    pill,
    h('main', { class: 'screen' }, screens[ui.tab]()),
    h('nav', { class: 'tabs', 'aria-label': 'Hoofdmenu' },
      TABS.map(([id, label]) => h('a', { href: `#/${id}`, class: ui.tab === id ? 'tab active' : 'tab', 'aria-current': ui.tab === id ? 'page' : null }, tabIcon(id), h('span', { text: label })))));
}

function tabIcon(id) {
  const svg = svgEl('svg', { viewBox: '0 0 24 24', width: '24', height: '24', fill: 'none', stroke: 'currentColor', 'stroke-width': '2', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true', focusable: 'false' });
  for (const d of ICONS[id]) svg.append(svgEl('path', { d }));
  return svg;
}

function loginScreen() {
  const err = h('p', { class: 'error', role: 'alert', text: S.status.error || '' });
  const input = h('input', { id: 'passcode', type: 'password', autocomplete: 'current-password', placeholder: 'Toegangscode', 'aria-label': 'Toegangscode', required: true });
  const btn = h('button', { type: 'submit', class: 'primary big', text: 'Inloggen' });
  return h('main', { class: 'center' },
    h('form', {
      class: 'login',
      onSubmit: async (e) => {
        e.preventDefault();
        btn.disabled = true;
        const r = await S.login(input.value);
        btn.disabled = false;
        if (!r.ok) {
          err.textContent = r.error;
          input.select();
        }
      },
    },
    h('h1', { text: 'Boodschappen' }),
    h('p', { text: 'Vul de toegangscode van het huishouden in.' }),
    input, err, btn));
}

function emptyNote(text) {
  return h('p', { class: 'empty', text });
}

// ---------------------------------------------------------------- screen: lijst

function screenList() {
  const s = st();
  const list = currentList();
  const lines = listLines(list);

  const nameInput = h('input', { id: 'add-name', type: 'text', list: 'item-names', autocomplete: 'off', autocapitalize: 'none', placeholder: 'bijv. melk', required: true });
  const qtyInput = h('input', { id: 'add-qty', type: 'number', min: '1', max: '99', value: '1', inputmode: 'numeric', 'aria-label': 'Aantal', class: 'qty-input' });
  const form = h('form', {
    class: 'add-form',
    onSubmit: (e) => {
      e.preventDefault();
      const q = Math.max(1, Math.min(99, parseInt(qtyInput.value, 10) || 1));
      const item = addToList(nameInput.value, q);
      if (!item) return;
      nameInput.value = '';
      qtyInput.value = '1';
      render(true);
      document.getElementById('add-name').focus();
    },
  },
  field('Product', nameInput, 'grow'), field('Aantal', qtyInput, 'narrow'), h('button', { type: 'submit', class: 'primary', text: 'Toevoegen' }),
  h('datalist', { id: 'item-names' }, s.items.slice().sort((a, b) => a.name.localeCompare(b.name)).map((i) => h('option', { value: i.name }))));

  const rows = lines.map((li) => {
    const item = s.items.find((i) => i.id === li.item_id);
    if (!item) return null;
    return h('li', { class: 'row' },
      h('div', { class: 'grow' },
        h('span', { class: 'name', text: item.name }),
        item.pack_name ? h('span', { class: 'chip', text: `per ${item.pack_name}` }) : null,
        li.need_text ? h('div', { class: 'hint', text: `Nodig: ${li.need_text}` }) : null,
        !hasAnyConfirmedPrice(item.id) ? h('a', { href: '#/prijzen', class: 'chip warn', text: 'prijs ontbreekt', onClick: () => { ui.filter = item.name; ui.open.add(item.id); } }) : null),
      h('div', { class: 'stepper' },
        h('button', { type: 'button', 'aria-label': `Minder ${item.name}`, onClick: () => { if (li.qty > 1) { S.patch('list_items', li.id, { qty: li.qty - 1 }); render(true); } else removeLine(li, item); }, text: '−' }),
        h('span', { class: 'qty', text: String(li.qty) }),
        h('button', { type: 'button', 'aria-label': `Meer ${item.name}`, onClick: () => { S.patch('list_items', li.id, { qty: Math.min(99, li.qty + 1) }); render(true); }, text: '+' })),
      h('button', { type: 'button', class: 'icon', 'aria-label': `Verwijder ${item.name}`, onClick: () => removeLine(li, item), text: '×' }));
  });

  const lastDone = s.lists.filter((l) => l.status === 'done').sort((a, b) => (a.created_at < b.created_at ? 1 : -1))[0];
  const copyBtn = !lines.length && lastDone && s.list_items.some((li) => li.list_id === lastDone.id)
    ? h('button', {
      type: 'button', class: 'secondary', text: 'Vorige lijst overnemen',
      onClick: () => {
        for (const li of s.list_items.filter((x) => x.list_id === lastDone.id)) {
          const item = s.items.find((i) => i.id === li.item_id);
          if (item) addToList(item.name, li.qty);
        }
        render(true);
      },
    }) : null;

  return h('section', null,
    h('h1', { text: list ? list.name : 'Boodschappenlijst' }),
    form,
    lines.length ? h('ul', { class: 'rows' }, rows) : emptyNote('Je lijst is nog leeg. Typ hierboven wat je nodig hebt.'),
    copyBtn);
}

// ---------------------------------------------------------------- screen: recepten

const unitOptions = () => Object.keys(INPUT_UNITS).map((u) => h('option', { value: u, text: u }));
const recipeIngredients = (r) => st().recipe_ingredients.filter((i) => i.recipe_id === r.id).sort(byCreated);

function screenRecipes() {
  const s = st();
  const recipes = s.recipes.slice().sort((a, b) => a.name.localeCompare(b.name));
  const planned = recipes.filter((r) => r.planned);

  const nameIn = h('input', { id: 'new-recipe', type: 'text', placeholder: 'bijv. pasta pesto', required: true });
  const portIn = h('input', { id: 'new-portions', type: 'number', min: '1', max: '50', value: '2', inputmode: 'numeric', 'aria-label': 'Aantal porties', class: 'qty-input' });
  const form = h('form', {
    class: 'add-form',
    onSubmit: (e) => {
      e.preventDefault();
      const name = nameIn.value.trim().replace(/\s+/g, ' ');
      if (!name) return;
      const id = S.uid();
      S.upsert('recipes', { id, name, portions: Math.max(1, Math.min(50, parseInt(portIn.value, 10) || 2)), planned: 0, created_at: S.nowIso() });
      ui.open.add(id);
      render(true);
    },
  }, field('Nieuw recept', nameIn, 'grow'), field('Porties', portIn, 'narrow'), h('button', { type: 'submit', class: 'primary', text: 'Toevoegen' }));

  const merge = planned.length
    ? h('div', { class: 'bar' },
      h('div', null, h('span', { class: 'label', text: 'Deze week' }), h('strong', { text: `${planned.length} ${planned.length === 1 ? 'recept' : 'recepten'}` })),
      h('button', { type: 'button', class: 'primary', text: 'Zet op lijst', onClick: () => mergePlanned(planned) }))
    : null;

  const cards = recipes.map((r) => recipeCard(r));
  return h('section', null,
    h('h1', { text: 'Recepten' }),
    h('p', { class: 'hint', text: 'Vink de recepten voor deze week aan en zet ze in één keer op je lijst. Basisspullen (zout, olie…) markeer je als "heb ik thuis": die komen nooit op de lijst.' }),
    form,
    cards.length ? cards : emptyNote('Nog geen recepten. Voeg er hierboven een toe.'),
    merge);
}

function mergePlanned(planned) {
  const s = st();
  const lines = planToList(planned.map((r) => r.id), s.recipe_ingredients, s.items);
  if (!lines.length) { toast('Deze recepten hebben nog geen ingrediënten om te kopen.'); return; }
  for (const l of lines) addToList(l.name, l.qty, l.needText);
  for (const r of planned) S.patch('recipes', r.id, { planned: 0 });
  toast(`${lines.length} producten op je lijst gezet`);
  location.hash = '#/lijst';
  ui.tab = 'lijst';
  render(true);
}

function recipeCard(r) {
  const s = st();
  const ings = recipeIngredients(r);
  const cost = recipeCost(r, s.recipe_ingredients, s.items, s.prices, S.todayStr());
  const costText = ings.some((i) => !i.pantry) && cost.totalCents > 0
    ? `≈ ${formatEuro(cost.perPortionCents)} p.p.${cost.missing.length ? ' (deels)' : ''}` : '';

  const plan = h('input', {
    type: 'checkbox', checked: !!r.planned, 'aria-label': `${r.name} deze week`, class: 'plan-check',
    onChange: (e) => { S.patch('recipes', r.id, { planned: e.target.checked ? 1 : 0 }); render(true); },
  });
  plan.addEventListener('click', (e) => e.stopPropagation());

  const d = h('details', { class: 'card', open: ui.open.has(r.id) ? true : null },
    h('summary', null,
      h('label', { class: 'plan-label', onClick: (e) => e.stopPropagation() }, plan, h('span', { class: 'name', text: r.name })),
      h('span', { class: 'chips' }, h('span', { class: 'chip', text: `${r.portions} p.` }), costText ? h('span', { class: 'chip', text: costText }) : null)),
    h('div', { class: 'edit-row' },
      h('label', { class: 'field' }, h('span', { text: 'Naam' }), h('input', {
        id: `rn-${r.id}`, type: 'text', value: r.name, 'aria-label': 'Naam recept',
        onChange: (e) => { const v = e.target.value.trim(); if (v) S.patch('recipes', r.id, { name: v }); else e.target.value = r.name; },
      })),
      h('label', { class: 'field' }, h('span', { text: 'Porties' }), h('input', {
        id: `rp-${r.id}`, type: 'number', min: '1', max: '50', value: String(r.portions), inputmode: 'numeric', 'aria-label': 'Porties',
        onChange: (e) => { const v = parseInt(e.target.value, 10); if (v >= 1 && v <= 50) S.patch('recipes', r.id, { portions: v }); else e.target.value = String(r.portions); },
      }))),
    ings.length ? h('ul', { class: 'rows' }, ings.map((ing) => ingredientRow(ing))) : h('p', { class: 'hint', text: 'Nog geen ingrediënten.' }),
    cost.missing.length ? h('p', { class: 'hint', text: `Kosten zonder: ${[...new Set(cost.missing)].join(', ')} (geen prijs of verpakkingsinhoud).` }) : null,
    ings.some((i) => !i.pantry) ? h('p', { class: 'hint', text: 'Kosten zijn een schatting: de goedkoopste bevestigde prijs, naar rato van wat je gebruikt.' }) : null,
    ingredientForm(r),
    h('button', {
      type: 'button', class: 'danger', text: 'Recept verwijderen',
      onClick: () => { if (confirm(`"${r.name}" verwijderen?`)) { S.remove('recipes', r.id); render(true); } },
    }));
  d.addEventListener('toggle', () => (d.open ? ui.open.add(r.id) : ui.open.delete(r.id)));
  return d;
}

function ingredientRow(ing) {
  const item = st().items.find((i) => i.id === ing.item_id);
  if (!item) return null;
  return h('li', { class: 'row' },
    h('div', { class: 'grow' },
      h('span', { class: 'name', text: `${formatAmount(ing.amount, ing.unit)} ${item.name}` }),
      ing.pantry ? h('span', { class: 'chip', text: 'heb ik thuis' }) : null),
    h('button', { type: 'button', class: 'icon', 'aria-label': `Verwijder ${item.name}`, text: '×', onClick: () => { S.remove('recipe_ingredients', ing.id); render(true); } }));
}

function ingredientForm(r) {
  const name = h('input', { id: `in-${r.id}`, type: 'text', list: 'item-names-r', autocomplete: 'off', placeholder: 'Product (bijv. kipfilet)', 'aria-label': 'Product', required: true });
  const amount = h('input', { id: `ia-${r.id}`, type: 'text', inputmode: 'decimal', placeholder: 'Hoeveel', 'aria-label': 'Hoeveelheid', required: true });
  const unit = h('select', { id: `iu-${r.id}`, 'aria-label': 'Eenheid' }, unitOptions());
  const pantry = h('input', { id: `ip-${r.id}`, type: 'checkbox' });
  return h('form', {
    class: 'ing-form',
    onSubmit: (e) => {
      e.preventDefault();
      const n = Number(amount.value.trim().replace(',', '.'));
      const base = toBase(n, unit.value);
      if (!base) { toast('Vul een hoeveelheid in, bijvoorbeeld 300 of 1,5'); return; }
      const item = findOrCreateItem(name.value);
      if (!item) return;
      S.upsert('recipe_ingredients', { id: S.uid(), recipe_id: r.id, item_id: item.id, amount: base.amount, unit: base.unit, pantry: pantry.checked ? 1 : 0, created_at: S.nowIso() });
      ui.open.add(r.id);
      render(true);
      const again = document.getElementById(`in-${r.id}`);
      if (again) again.focus();
    },
  },
  h('h2', { text: 'Ingrediënt toevoegen' }),
  name,
  h('div', { class: 'offer-row' }, amount, unit),
  h('label', { class: 'check-inline' }, pantry, h('span', { text: 'Heb ik thuis (komt niet op de lijst)' })),
  h('button', { type: 'submit', class: 'secondary', text: 'Toevoegen' }),
  h('datalist', { id: 'item-names-r' }, st().items.map((i) => h('option', { value: i.name }))));
}

// ---------------------------------------------------------------- screen: prijzen

function screenPrices() {
  const s = st();
  const filter = ui.filter.trim().toLowerCase();
  const items = s.items.slice().sort((a, b) => a.name.localeCompare(b.name)).filter((i) => !filter || i.name.toLowerCase().includes(filter));

  const search = h('input', { id: 'price-filter', type: 'search', placeholder: 'Zoek…', value: ui.filter, 'aria-label': 'Zoek een product', onInput: (e) => { ui.filter = e.target.value; dirty = true; } });
  search.addEventListener('change', () => render(true));
  search.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); render(true); } });

  const newItem = h('input', { id: 'new-item', type: 'text', placeholder: 'bijv. rijst' });
  const addForm = h('form', {
    class: 'add-form',
    onSubmit: (e) => {
      e.preventDefault();
      const name = newItem.value.trim().replace(/\s+/g, ' ');
      if (!name) return;
      let item = st().items.find((i) => i.name.toLowerCase() === name.toLowerCase());
      if (!item) {
        item = { id: S.uid(), name, created_at: S.nowIso() };
        S.upsert('items', item);
      }
      ui.open.add(item.id);
      ui.filter = '';
      render(true);
    },
  }, field('Nieuw product', newItem, 'grow'), h('button', { type: 'submit', class: 'secondary', text: 'Toevoegen' }));

  const cards = items.map((item) => {
    const chips = STORES.map((store) => {
      const reg = latestRegular(s.prices, item.id, store);
      const ind = !reg ? latestRegular(s.prices, item.id, store, { confirmedOnly: false }) : null;
      if (reg) return h('span', { class: 'chip', text: `${store} ${formatEuro(reg.price_cents)}` });
      if (ind) return h('span', { class: 'chip ind', title: 'Onbevestigd', text: `${store} ~${formatEuro(ind.price_cents)}` });
      return null;
    });
    const d = h('details', { class: 'card', open: ui.open.has(item.id) || filter ? true : null },
      h('summary', null, h('span', { class: 'name', text: item.name }), h('span', { class: 'chips' }, chips)),
      h('p', { class: 'hint', text: 'Vul per winkel de prijs in van het product dat je daar zou kopen. Prijzen met een ~ zijn onbevestigd en tellen niet mee in je besparing.' }),
      packBlock(item),
      STORES.map((store) => priceBlock(item, store)),
      h('button', {
        type: 'button', class: 'danger', text: 'Product verwijderen',
        onClick: () => { if (confirm(`"${item.name}" verwijderen, met alle prijzen, uit de lijst en uit recepten?`)) { S.remove('items', item.id); render(true); } },
      }));
    d.addEventListener('toggle', () => (d.open ? ui.open.add(item.id) : ui.open.delete(item.id)));
    return d;
  });

  return h('section', null,
    h('h1', { text: 'Prijzen' }),
    field('Zoeken', search), addForm,
    cards.length ? cards : emptyNote(s.items.length ? 'Geen producten gevonden.' : 'Nog geen producten. Voeg er hierboven een toe.'));
}

function packBlock(item) {
  const size = h('input', {
    id: `pack-${item.id}`, type: 'text', inputmode: 'decimal', placeholder: 'bijv. 500', value: item.pack_size ? String(item.pack_size).replace('.', ',') : '',
    'aria-label': `Inhoud van een verpakking ${item.name}`,
  });
  const unit = h('select', { id: `packu-${item.id}`, 'aria-label': `Eenheid verpakking ${item.name}` },
    ['g', 'ml', 'stuk'].map((u) => h('option', { value: u, text: u, selected: (item.pack_unit || 'g') === u ? true : null })));
  const save = () => {
    const raw = size.value.trim().replace(',', '.');
    if (!raw) { S.patch('items', item.id, { pack_size: null, pack_unit: null }); return; }
    const n = Number(raw);
    if (!Number.isFinite(n) || n <= 0) { toast('Vul een getal in, bijvoorbeeld 500'); return; }
    S.patch('items', item.id, { pack_size: n, pack_unit: unit.value });
  };
  size.addEventListener('change', save);
  unit.addEventListener('change', () => { if (size.value.trim()) save(); });
  const pname = h('input', {
    id: `packn-${item.id}`, type: 'text', list: 'pack-names', autocomplete: 'off', placeholder: 'bijv. tros, zak, fles', value: item.pack_name || '',
    'aria-label': `Hoe heet een verpakking ${item.name}`,
    onChange: (e) => { const v = e.target.value.trim().slice(0, 20); S.patch('items', item.id, { pack_name: v || null }); },
  });
  return h('div', { class: 'store-block pack' },
    h('p', { class: 'hint', text: 'Hoeveel zit er in één verpakking? Voor bananen bijvoorbeeld: 5 stuk, naam "tros". Nodig om recepten om te rekenen naar verpakkingen.' }),
    h('div', { class: 'offer-row' },
      h('label', { class: 'field' }, h('span', { text: 'Inhoud verpakking' }), size),
      h('label', { class: 'field' }, h('span', { text: 'Eenheid' }), unit)),
    h('label', { class: 'field' }, h('span', { text: 'Hoe heet één verpakking? (alleen voor de weergave)' }), pname),
    h('datalist', { id: 'pack-names' }, ['tros', 'zak', 'pak', 'fles', 'pot', 'doos', 'blik'].map((n) => h('option', { value: n }))));
}

function priceBlock(item, store) {
  const s = st();
  const reg = latestRegular(s.prices, item.id, store);
  const ind = !reg ? latestRegular(s.prices, item.id, store, { confirmedOnly: false }) : null;
  const off = latestOfferRow(s.prices, item.id, store);
  const today = S.todayStr();
  const expired = off && (!off.valid_to || off.valid_to < today);

  const regInput = h('input', {
    id: `reg-${item.id}-${store}`, type: 'text', inputmode: 'decimal', placeholder: ind ? `~${centsToInput(ind.price_cents)}` : '0,00',
    value: reg ? centsToInput(reg.price_cents) : '', 'aria-label': `${store} normale prijs van ${item.name}`,
    onChange: (e) => {
      const raw = e.target.value.trim();
      const c = parseCents(raw);
      if (raw && c === null) { toast('Vul een bedrag in, bijvoorbeeld 1,49'); return; }
      savePrice(item.id, store, false, c, null);
    },
  });
  const offInput = h('input', {
    id: `off-${item.id}-${store}`, type: 'text', inputmode: 'decimal', placeholder: '0,00',
    value: off && !expired ? centsToInput(off.price_cents) : '', 'aria-label': `${store} aanbiedingsprijs van ${item.name}`,
  });
  const dateInput = h('input', { id: `offd-${item.id}-${store}`, type: 'date', value: off && !expired ? off.valid_to : '', 'aria-label': `${store} aanbieding geldig t/m` });
  const saveOffer = () => {
    const raw = offInput.value.trim();
    const c = parseCents(raw);
    if (raw && c === null) { toast('Vul een bedrag in, bijvoorbeeld 1,49'); return; }
    savePrice(item.id, store, true, c, dateInput.value || null);
  };
  offInput.addEventListener('change', saveOffer);
  dateInput.addEventListener('change', saveOffer);

  return h('fieldset', { class: 'store-block' },
    h('legend', { text: store }),
    h('label', { class: 'field' }, h('span', { text: 'Normale prijs (€)' }), regInput),
    ind ? h('div', { class: 'ind-row' },
      h('span', { text: `Onbevestigd uit folder: ${formatEuro(ind.price_cents)}` }),
      h('button', { type: 'button', class: 'secondary small', text: 'Klopt, bevestig', onClick: () => { savePrice(item.id, store, false, ind.price_cents, null); render(true); } })) : null,
    h('div', { class: 'offer-row' },
      h('label', { class: 'field' }, h('span', { text: 'Aanbieding (€)' }), offInput),
      h('label', { class: 'field' }, h('span', { text: 'Geldig t/m' }), dateInput)),
    expired ? h('p', { class: 'hint', text: `Vorige aanbieding verlopen (${formatEuro(off.price_cents)}).` }) : null);
}

// ---------------------------------------------------------------- screen: verdeling

function storeOrder(plan) {
  return Object.keys(plan.byStore).sort((a, b) => (a === HOME ? -1 : b === HOME ? 1 : STORES.indexOf(a) - STORES.indexOf(b)));
}

function planLine(l, withHints = true) {
  return h('li', { class: 'row' },
    h('div', { class: 'grow' },
      h('span', { class: 'name', text: lineLabel(l) }),
      l.kind === 'offer' ? h('span', { class: 'chip offer', text: l.validTo ? `aanbieding t/m ${dateNl(l.validTo)}` : 'aanbieding' }) : null,
      withHints && l.hints && l.hints.length
        ? h('div', { class: 'hint', text: `Onbevestigd mogelijk goedkoper: ${l.hints.map((x) => `${x.store} ${formatEuro(x.price)}`).join(', ')}` }) : null),
    h('span', { class: 'amount', text: formatEuro(l.totalCents) }));
}

function screenSplit() {
  const list = currentList();
  const plan = computePlan(list);
  const sec = h('div', { class: 'split' });
  if (!list || !listLines(list).length) {
    sec.append(emptyNote('Voeg eerst producten toe op het tabblad Lijst.'));
    return sec;
  }

  const saved = plan.baselineCents - plan.plannedCents;
  sec.append(h('div', { class: 'summary' },
    h('div', null, h('span', { class: 'label', text: 'Normaal bij AH' }), h('strong', { text: formatEuro(plan.baselineCents) })),
    h('div', null, h('span', { class: 'label', text: 'Jouw plan' }), h('strong', { text: formatEuro(plan.plannedCents) })),
    h('div', { class: 'saved' }, h('span', { class: 'label', text: 'Je bespaart' }), h('strong', { text: formatEuro(saved) }))));
  sec.append(h('p', { class: 'hint', text: `Waarvan winkelkeuze ${formatEuro(plan.storeSwitchCents)} en aanbiedingen ${formatEuro(plan.offerCents)}. Alleen bevestigde prijzen tellen mee.` }));

  for (const d of plan.dropped) {
    sec.append(h('p', { class: 'note', text: `${d.store} overgeslagen: dat scheelt maar ${formatEuro(d.extraCents)} (drempel ${formatEuro(threshold())}).` }));
  }
  for (const store of storeOrder(plan)) {
    const g = plan.byStore[store];
    sec.append(h('div', { class: 'group' },
      h('h2', null, store, h('span', { class: 'total', text: formatEuro(g.totalCents) })),
      h('ul', { class: 'rows' }, g.lines.map((l) => planLine(l)))));
  }
  if (plan.noPrice.length) {
    sec.append(h('div', { class: 'group' },
      h('h2', null, 'Zonder prijs'),
      h('p', { class: 'hint', text: 'Voor deze producten is nog geen bevestigde prijs. Ze tellen niet mee.' }),
      h('ul', { class: 'rows' }, plan.noPrice.map((l) => h('li', { class: 'row' }, h('span', { class: 'name', text: `${l.qty > 1 ? `${l.qty}× ` : ''}${l.name}` }))))));
    sec.append(h('a', { href: '#/prijzen', class: 'secondary linkbtn', text: 'Prijzen invullen' }));
  }

  const thInput = h('input', {
    id: 'threshold', type: 'text', inputmode: 'decimal', value: centsToInput(threshold()), 'aria-label': 'Drempel voor een extra winkel in euro',
    onChange: (e) => {
      const c = parseCents(e.target.value);
      if (c === null) { toast('Vul een bedrag in, bijvoorbeeld 2,00'); e.target.value = centsToInput(threshold()); return; }
      S.upsert('settings', { id: 'trip_threshold_cents', value: String(c) });
      render(true);
    },
  });
  sec.append(h('label', { class: 'field threshold' },
    h('span', { text: 'Extra winkel pas bezoeken vanaf een besparing van (€)' }), thInput));
  return sec;
}

// ---------------------------------------------------------------- screen: winkel

function screenShop() {
  const list = currentList();
  const plan = computePlan(list);
  const sec = h('section', null, h('h1', { text: 'Winkel' }));

  const nameInput = h('input', { id: 'quick-name', type: 'text', list: 'item-names', autocomplete: 'off', placeholder: 'Product' });
  sec.append(h('form', {
    class: 'add-form',
    onSubmit: (e) => {
      e.preventDefault();
      const item = addToList(nameInput.value, 1);
      if (!item) return;
      nameInput.value = '';
      const line = computePlan(currentList()).lines.find((l) => l.item_id === item.id);
      toast(!line || line.status !== 'ok' ? `${item.name} toegevoegd (nog geen prijs)` : `${item.name} toegevoegd: ${line.store} ${formatEuro(line.unitCents)}`);
      render(true);
    },
  }, field('Iets vergeten?', nameInput, 'grow'), h('button', { type: 'submit', class: 'secondary', text: 'Toevoegen' }),
  h('datalist', { id: 'item-names' }, st().items.map((i) => h('option', { value: i.name })))));

  if (!list || !plan.lines.length) {
    sec.append(emptyNote('Je lijst is leeg. Voeg producten toe op het tabblad Lijst.'));
    return sec;
  }

  const savedNow = plan.baselineCents - plan.plannedCents;
  sec.append(h('p', { class: 'plan-line' }, 'Plan ', h('strong', { text: formatEuro(plan.plannedCents) }), ' · je bespaart ', h('strong', { text: formatEuro(savedNow) })));

  const stores = storeOrder(plan);
  const tabsData = [...stores.map((x) => [x, plan.byStore[x].lines]), ...(plan.noPrice.length ? [['Zonder prijs', plan.noPrice]] : [])];
  if (!tabsData.some(([n]) => n === ui.storeTab)) ui.storeTab = tabsData[0][0];
  sec.append(h('div', { class: 'store-tabs', role: 'tablist' }, tabsData.map(([name, lines]) => {
    const open = lines.filter((l) => !l.checked).length;
    return h('button', {
      type: 'button', role: 'tab', 'aria-selected': ui.storeTab === name ? 'true' : 'false', class: ui.storeTab === name ? 'store-tab active' : 'store-tab',
      onClick: () => { ui.storeTab = name; render(true); },
    }, name, h('span', { class: 'count', text: String(open) }));
  })));

  const current = tabsData.find(([n]) => n === ui.storeTab)[1].slice().sort((a, b) => Number(a.checked) - Number(b.checked));
  sec.append(h('ul', { class: 'rows shop' }, current.map((l) => h('li', { class: l.checked ? 'row big done' : 'row big' },
    h('button', {
      type: 'button', class: 'check', role: 'checkbox', 'aria-checked': l.checked ? 'true' : 'false', 'aria-label': `${l.name} afvinken`,
      onClick: () => { S.patch('list_items', l.line_id, { checked: l.checked ? 0 : 1 }); render(true); },
    }, h('span', { class: 'box', text: l.checked ? '✓' : '' })),
    h('div', { class: 'grow' },
      h('span', { class: 'name', text: lineLabel(l) }),
      l.kind === 'offer' ? h('span', { class: 'chip offer', text: l.validTo ? `aanbieding t/m ${dateNl(l.validTo)}` : 'aanbieding' }) : null),
    l.status === 'ok' ? h('span', { class: 'amount', text: formatEuro(l.totalCents) }) : null))));

  const split = h('details', { class: 'card', open: ui.open.has('split') ? true : null },
    h('summary', null, h('span', { class: 'name', text: 'Verdeling per winkel en instellingen' })),
    screenSplit());
  split.addEventListener('toggle', () => (split.open ? ui.open.add('split') : ui.open.delete('split')));
  sec.append(split);

  const checkedTotal = plan.lines.filter((l) => l.status === 'ok' && l.checked).reduce((a, l) => a + l.totalCents, 0);
  sec.append(h('div', { class: 'bar' },
    h('div', null, h('span', { class: 'label', text: 'Afgevinkt' }), h('strong', { text: `${formatEuro(checkedTotal)} / ${formatEuro(plan.plannedCents)}` })),
    h('button', { type: 'button', class: 'primary', text: 'Klaar met winkelen', onClick: () => finishDialog(list, plan) })));
  return sec;
}

function finishDialog(list, plan) {
  const anyChecked = plan.lines.some((l) => l.checked);
  const bought = anyChecked ? plan.lines.filter((l) => l.checked) : plan.lines;
  const totals = sumLines(bought);
  const actual = h('input', { id: 'f-actual', type: 'text', inputmode: 'decimal', placeholder: '0,00', 'aria-label': 'Totaal op de bon' });
  const extras = h('input', { id: 'f-extras', type: 'text', inputmode: 'decimal', placeholder: '0,00', 'aria-label': 'Waarvan niet op de lijst' });
  const err = h('p', { class: 'error', role: 'alert' });
  const dlg = h('dialog', { class: 'dialog' },
    h('form', {
      method: 'dialog',
      onSubmit: (e) => {
        e.preventDefault();
        const a = actual.value.trim() ? parseCents(actual.value) : null;
        const x = extras.value.trim() ? parseCents(extras.value) : 0;
        if ((actual.value.trim() && a === null) || (extras.value.trim() && x === null)) { err.textContent = 'Vul bedragen in zoals 23,45'; return; }
        if (a === null && x) { err.textContent = 'Vul eerst het totaal op de bon in.'; return; }
        if (a !== null && x > a) { err.textContent = 'Dat bedrag is groter dan het totaal.'; return; }
        const snap = tripSavings(totals, a === null ? null : { actualCents: a, extrasCents: x });
        const lines = bought.filter((l) => l.status === 'ok').slice(0, 80).map((l) => ({ name: l.name, qty: l.qty, store: l.store, unit: l.unitCents, kind: l.kind }));
        S.upsert('trips', { id: S.uid(), list_id: list.id, finished_at: S.nowIso(), ...snap, lines_json: JSON.stringify(lines) });
        S.patch('lists', list.id, { status: 'done' });
        const leftover = anyChecked ? plan.lines.filter((l) => !l.checked) : [];
        if (leftover.length) {
          const nl = { id: S.uid(), name: `Lijst ${dateNl(S.todayStr())}`, status: 'open', created_at: S.nowIso() };
          S.upsert('lists', nl);
          for (const l of leftover) S.upsert('list_items', { id: S.uid(), list_id: nl.id, item_id: l.item_id, qty: l.qty, checked: 0, created_at: S.nowIso() });
        }
        dlg.close();
        dlg.remove();
        ui.tab = 'besparing';
        location.hash = '#/besparing';
        toast(snap.estimated ? `Opgeslagen. Geschat bespaard: ${formatEuro(snap.saved_cents)}` : `Opgeslagen. Bespaard: ${formatEuro(snap.saved_cents)}`);
        render(true);
      },
    },
    h('h2', { text: 'Klaar met winkelen' }),
    h('p', { text: anyChecked ? `Berekend over ${bought.length} afgevinkte producten.${plan.lines.length > bought.length ? ` De rest (${plan.lines.length - bought.length}) gaat mee naar je volgende lijst.` : ''}` : `Je hebt niets afgevinkt, dus ik reken met alle ${bought.length} producten.` }),
    h('p', { class: 'hint', text: `Plan: ${formatEuro(totals.plannedCents)}. Normaal bij AH: ${formatEuro(totals.baselineCents)}.` }),
    h('label', { class: 'field' }, h('span', { text: 'Totaal op de bon (€), laat leeg als je het niet weet' }), actual),
    h('label', { class: 'field' }, h('span', { text: 'Waarvan niet op de lijst (€), bijvoorbeeld extra dingen' }), extras),
    err,
    h('div', { class: 'dialog-actions' },
      h('button', { type: 'button', class: 'secondary', text: 'Annuleren', onClick: () => { dlg.close(); dlg.remove(); } }),
      h('button', { type: 'submit', class: 'primary', text: 'Opslaan' }))));
  document.body.append(dlg);
  dlg.showModal();
}

// ---------------------------------------------------------------- screen: besparing

function screenSavings() {
  const s = st();
  const trips = s.trips.slice().sort((a, b) => (a.finished_at < b.finished_at ? -1 : 1));
  const sec = h('section', null, h('h1', { text: 'Besparing' }));
  const c = cumulative(trips);

  if (!trips.length) {
    sec.append(emptyNote('Nog geen afgeronde boodschappen. Rond een lijst af op het tabblad Winkel, dan zie je hier wat je bespaart.'));
  } else {
    sec.append(h('div', { class: 'hero' },
      h('span', { class: 'label', text: `Bespaard sinds ${dateNl(localDate(c.since))} (${c.count} ${c.count === 1 ? 'lijst' : 'lijsten'})` }),
      h('strong', { text: formatEuro(c.savedCents) }),
      h('span', { class: 'hint', text: `Winkelkeuze ${formatEuro(c.storeSwitchCents)} · aanbiedingen ${formatEuro(c.offerCents)}${c.deviationCents ? ` · verschil met plan ${formatEuro(c.deviationCents)}` : ''}` }),
      c.estimatedCount ? h('span', { class: 'hint', text: `${c.estimatedCount} van de lijsten is geschat, zonder bon.` }) : null));
    sec.append(h('h2', { text: 'Per keer' }), savingsChart(trips));
    sec.append(h('table', { class: 'trips' },
      h('thead', null, h('tr', null, ['Datum', 'Lijst', 'Normaal AH', 'Betaald', 'Bespaard'].map((t) => h('th', { text: t })))),
      h('tbody', null, trips.slice().reverse().map((t) => {
        const paid = t.actual_cents === null ? t.planned_cents : t.actual_cents - t.extras_cents;
        const list = s.lists.find((l) => l.id === t.list_id);
        return h('tr', null,
          h('td', { text: dateNl(localDate(t.finished_at)) }),
          h('td', { text: list ? list.name : '(verwijderd)' }),
          h('td', { text: formatEuro(t.baseline_cents) }),
          h('td', { text: `${formatEuro(paid)}${t.estimated ? ' *' : ''}` }),
          h('td', { text: formatEuro(t.saved_cents) }));
      }))),
    h('p', { class: 'hint', text: '* geschat op basis van het plan, zonder bon' }));
  }

  const file = h('input', { type: 'file', accept: 'application/json,.json', class: 'hidden', id: 'import-file', 'aria-label': 'Back-upbestand kiezen',
    onChange: async (e) => {
      const f = e.target.files[0];
      e.target.value = '';
      if (!f) return;
      if (!confirm('Importeren vervangt alle gegevens op alle apparaten. Doorgaan?')) return;
      try {
        await S.importData(JSON.parse(await f.text()));
        toast('Back-up teruggezet');
      } catch (err) {
        toast(err.message || 'Importeren mislukt');
      }
      render(true);
    } });
  sec.append(h('div', { class: 'group' },
    h('h2', { text: 'Back-up en account' }),
    h('div', { class: 'btn-row' },
      h('button', { type: 'button', class: 'secondary', text: 'Back-up downloaden', onClick: () => {
        const blob = new Blob([JSON.stringify(S.exportData(), null, 2)], { type: 'application/json' });
        const a = h('a', { href: URL.createObjectURL(blob), download: `boodschappen-back-up-${S.todayStr()}.json` });
        document.body.append(a);
        a.click();
        a.remove();
      } }),
      h('button', { type: 'button', class: 'secondary', text: 'Back-up terugzetten', onClick: () => file.click() }),
      h('button', { type: 'button', class: 'secondary', text: 'Uitloggen', onClick: async () => {
        if (S.status.pending && !confirm(`Er zijn ${S.status.pending} wijzigingen die nog niet zijn verstuurd. Die gaan verloren. Toch uitloggen?`)) return;
        await S.logout();
      } })),
    file));
  return sec;
}

/** One series of columns (saved per trip), last 12 trips. Thin columns, rounded data end, hover/tap tooltip. */
function savingsChart(trips) {
  const data = trips.slice(-12);
  const W = 320, H = 150, L = 44, R = 8, T = 18, B = 22;
  const vals = data.map((t) => t.saved_cents);
  const max = Math.max(0, ...vals);
  const min = Math.min(0, ...vals);
  const span = max - min || 100;
  const y = (v) => T + ((max - v) / span) * (H - T - B);
  const band = (W - L - R) / data.length;
  const bw = Math.min(24, band - 4);

  const svg = svgEl('svg', { viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': `Besparing per keer, laatste ${data.length}. Zie ook de tabel hieronder.` });
  const tip = h('div', { class: 'chart-tip', role: 'status' });
  const hline = (v) => {
    svg.append(svgEl('line', { x1: L, x2: W - R, y1: y(v), y2: y(v), class: 'grid' }));
    const t = svgEl('text', { x: L - 6, y: y(v) + 3, class: 'axis', 'text-anchor': 'end' });
    t.textContent = formatEuro(v).replace('\u00a0', '');
    svg.append(t);
  };
  hline(0);
  if (max > 0) hline(max);
  if (min < 0) hline(min);

  data.forEach((t, i) => {
    const cx = L + band * (i + 0.5);
    const x = cx - bw / 2;
    const v = t.saved_cents;
    const y0 = y(0);
    const y1 = y(v);
    const hgt = Math.abs(y1 - y0);
    if (hgt >= 0.5) {
      const r = Math.min(4, hgt / 2);
      const d = v >= 0
        ? `M${x},${y0} V${y1 + r} Q${x},${y1} ${x + r},${y1} H${x + bw - r} Q${x + bw},${y1} ${x + bw},${y1 + r} V${y0} Z`
        : `M${x},${y0} V${y1 - r} Q${x},${y1} ${x + r},${y1} H${x + bw - r} Q${x + bw},${y1} ${x + bw},${y1 - r} V${y0} Z`;
      svg.append(svgEl('path', { d, class: 'bar' }));
    }
    const label = `${dateNl(localDate(t.finished_at))}: ${formatEuro(v)} bespaard${t.estimated ? ' (geschat)' : ''}`;
    const hit = svgEl('rect', { x: L + band * i, y: 0, width: band, height: H - B, class: 'hit', tabindex: '0', 'aria-label': label });
    const show = () => {
      tip.textContent = label;
      tip.style.left = `${(cx / W) * 100}%`;
      tip.classList.add('show');
    };
    hit.addEventListener('pointerenter', show);
    hit.addEventListener('pointerdown', show);
    hit.addEventListener('focus', show);
    hit.addEventListener('pointerleave', () => tip.classList.remove('show'));
    hit.addEventListener('blur', () => tip.classList.remove('show'));
    svg.append(hit);
    if (i === data.length - 1) {
      const tx = svgEl('text', { x: cx, y: (v >= 0 ? y1 : y1 + 11) - (v >= 0 ? 4 : 0), class: 'value', 'text-anchor': 'middle' });
      tx.textContent = formatEuro(v).replace('\u00a0', '');
      svg.append(tx);
    }
  });
  for (const [i, anchor] of [[0, 'start'], [data.length - 1, 'end']]) {
    if (i === data.length - 1 && data.length === 1) continue;
    const tx = svgEl('text', { x: anchor === 'start' ? L + band * i + band / 2 - bw / 2 : L + band * (i + 0.5) + bw / 2, y: H - 6, class: 'axis', 'text-anchor': anchor });
    tx.textContent = dateNl(localDate(data[i].finished_at));
    svg.append(tx);
  }
  return h('div', { class: 'chart' }, svg, tip);
}

// ---------------------------------------------------------------- start

function route() {
  const id = (location.hash.match(/^#\/([a-z]+)/) || [])[1];
  ui.tab = id === 'verdeling' ? 'winkel' : TABS.some(([t]) => t === id) ? id : 'lijst';
}
window.addEventListener('hashchange', () => { route(); render(true); window.scrollTo(0, 0); });
document.addEventListener('focusout', () => { if (dirty) setTimeout(() => { if (dirty && !isTyping()) render(); }, 80); });
S.subscribe(() => render());
route();
render(true);
S.start();

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.js').catch(() => { /* app still works without it */ });
}
