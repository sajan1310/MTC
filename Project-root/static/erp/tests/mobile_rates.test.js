/**
 * The phone and tablet's Rates screen (asked 2026-12-06, Admin and Super
 * Admin): search an item, size or vendor; tap an item to compare its
 * vendors, ranked by their latest bill or PO, beside their Items Master
 * rates; and read every purchase with the date on it and the day it was
 * entered. getItemRates (rates_service.py) does the joining; this pins
 * what the screen makes of it.
 */

'use strict';

const fs = require('fs');
const path = require('path');

const VIEWS_HTML = fs.readFileSync(
  path.join(__dirname, '..', '..', '..', 'templates', 'erp', 'partials', 'mobile_views.html'), 'utf8'
);

function loadAsGlobal(relPath, exportName) {
  const code = fs
    .readFileSync(path.join(__dirname, '..', relPath), 'utf8')
    .replace(new RegExp(`^const ${exportName} = `, 'm'), `global.${exportName} = `);
  eval(code);
}

function sheet(id) {
  const at = VIEWS_HTML.indexOf(`id="${id}"`);
  const open = VIEWS_HTML.lastIndexOf('<div', at);
  return VIEWS_HTML.slice(open, VIEWS_HTML.indexOf('<!--', at));
}

function mount(user = { role: 'admin', tabLevels: null }) {
  jest.resetModules();
  global.fetch = jest.fn();
  document.body.innerHTML = `
    <div id="mapp-sheet-backdrop"></div>
    ${sheet('sheet-rates')}
    ${sheet('sheet-rate-item')}
    <div class="mb-toast-stack" id="mapp-toast-stack"></div>`;
  window.MOBILE_CURRENT_USER = user;
  loadAsGlobal('api.js', 'Api');
  loadAsGlobal('mobile.js', 'MApp');
  MApp.Sheet._stack = [];
}

afterEach(() => { delete window.MOBILE_CURRENT_USER; });

const purchase = extra => ({
  source: 'bill', number: '1', vendor: 'V', date: '12/11/2026', dateIso: '2026-11-12',
  enteredOn: '12/11/2026', enteredIso: '2026-11-12', narration: '', qty: 10, unit: 'Pcs',
  price: 100, rate: 100, ratePerBaseUnit: 100, ...extra
});

const SEAT = {
  name: 'Maharaja-SEAT', size: '20 inch', narration: 'Black', unit: 'Pcs', baseUnit: 'Pcs', basePerUnit: 1,
  purchases: [
    purchase({ source: 'po', number: '231', vendor: 'Gupta & Sons', date: '20/11/2026', dateIso: '2026-11-20',
      enteredOn: '21/11/2026', enteredIso: '2026-11-21', price: 195, rate: 195, ratePerBaseUnit: 195 }),
    purchase({ number: '1043', vendor: 'Sharma Traders', price: 182, rate: 182, ratePerBaseUnit: 182 }),
    purchase({ number: '0987', vendor: 'Sharma Traders', date: '01/09/2026', dateIso: '2026-09-01',
      enteredOn: '01/09/2026', enteredIso: '2026-09-01', price: 175, rate: 175, ratePerBaseUnit: 175 })
  ],
  vendors: [
    { vendor: 'Sharma Traders', latest: 1, previous: 2, purchaseCount: 2, changePct: 4, masterRate: 182, masterRatePerBaseUnit: 182 },
    { vendor: 'Gupta & Sons', latest: 0, previous: null, purchaseCount: 1, changePct: null, masterRate: null, masterRatePerBaseUnit: null },
    { vendor: 'Rana Seats', latest: null, previous: null, purchaseCount: 0, changePct: null, masterRate: 201, masterRatePerBaseUnit: 201 }
  ],
  vendorNames: 'Sharma Traders, Gupta & Sons, Rana Seats',
  lowestRate: 182, lowestVendor: 'Sharma Traders', lowestQuoteRate: null,
  lastPurchaseIso: '2026-11-20', lastChangePct: null, masterSavedOn: '05/11/2026'
};

// Bought by the Gross; one PO line was typed in pieces.
const SPOKE = {
  name: 'R-SPOKE', size: '20 inch', narration: '', unit: 'Gross', baseUnit: 'Pcs', basePerUnit: 144,
  purchases: [
    purchase({ number: '8675', vendor: 'WeBest Bikes', qty: 300, unit: 'Gross', price: 112, rate: 112, ratePerBaseUnit: 0.777778 }),
    purchase({ source: 'po', number: '1321', vendor: 'Mahadev', qty: 200, unit: 'Pcs', price: 114, rate: 16416, ratePerBaseUnit: 114 })
  ],
  vendors: [
    { vendor: 'WeBest Bikes', latest: 0, previous: null, purchaseCount: 1, changePct: -2.5, masterRate: 112, masterRatePerBaseUnit: 0.777778 },
    { vendor: 'Mahadev', latest: 1, previous: null, purchaseCount: 1, changePct: null, masterRate: null, masterRatePerBaseUnit: null }
  ],
  vendorNames: 'WeBest Bikes, Mahadev',
  lowestRate: 112, lowestVendor: 'WeBest Bikes', lowestQuoteRate: null,
  lastPurchaseIso: '2026-11-12', lastChangePct: -2.5, masterSavedOn: '14/11/2026'
};

const GRIP = {
  name: 'Grip', size: '', narration: '', unit: 'Pcs', baseUnit: 'Pcs', basePerUnit: 1, purchases: [],
  vendors: [
    { vendor: 'Cheap', latest: null, previous: null, purchaseCount: 0, changePct: null, masterRate: 12, masterRatePerBaseUnit: 12 },
    { vendor: 'Dear', latest: null, previous: null, purchaseCount: 0, changePct: null, masterRate: 30, masterRatePerBaseUnit: 30 }
  ],
  vendorNames: 'Cheap, Dear',
  lowestRate: null, lowestVendor: '', lowestQuoteRate: 12, lastPurchaseIso: '', lastChangePct: null, masterSavedOn: '02/12/2026'
};

async function open(items = [SEAT, SPOKE, GRIP]) {
  MApp.Api.call = jest.fn(async () => ({ success: true, data: { items } }));
  await MApp.Rates.open();
}

const list = () => document.getElementById('rates-list');
const cards = () => [...list().querySelectorAll('[data-rate-item]')];
const cardOf = name => cards().find(c => c.querySelector('.mb-card-title').textContent === name);
const detail = () => document.getElementById('rate-item-body');
const text = el => el.textContent.replace(/\s+/g, ' ').trim();

// First in the file on purpose. "Show more" is one listener on the
// document per copy of mobile.js (MApp.Paging.init), and every mount()
// loads another copy: a copy left from an earlier test that opened an item
// re-registers its own renderItem when clicked, and draws its item here.
// The app loads mobile.js once.
describe('a long history', () => {
  beforeEach(mount);

  test('shows fifty purchases, then more on request', async () => {
    const many = Array.from({ length: 55 }, (_, i) => purchase({ number: String(100 + i), vendor: 'Sharma' }));
    const busy = {
      ...SEAT, name: 'Busy', purchases: many,
      vendors: [{ vendor: 'Sharma', latest: 0, previous: 1, purchaseCount: 55, changePct: 0, masterRate: null, masterRatePerBaseUnit: null }],
      vendorNames: 'Sharma', lowestVendor: 'Sharma', lowestRate: 100
    };
    await open([busy]);
    cardOf('Busy').click();
    expect(detail().querySelectorAll('.mb-rate-row')).toHaveLength(50);
    expect(text(detail())).toContain('Previous ₹100.00 on 12/11/2026 · the same now');

    detail().querySelector('.mb-load-more').click();
    expect(detail().querySelectorAll('.mb-rate-row')).toHaveLength(55);
  });
});

describe('the list', () => {
  beforeEach(mount);

  test('each item shows its lowest latest rate, who charged it and when it was last bought', async () => {
    await open();
    expect(MApp.Api.call).toHaveBeenCalledWith('getItemRates');
    expect(document.getElementById('sheet-rates').classList.contains('open')).toBe(true);
    expect(cards()).toHaveLength(3);

    const seat = text(cardOf('Maharaja-SEAT'));
    expect(seat).toContain('20 inch · Black');
    expect(seat).toContain('₹182.00 per Pcs');
    expect(seat).toContain('Lowest: Sharma Traders · 3 vendors');
    expect(seat).toContain('Last bought 20/11/2026 from Gupta & Sons');

    expect(text(cardOf('R-SPOKE'))).toContain('₹112.00 per Gross');
    expect(text(cardOf('R-SPOKE'))).toContain('▼ 2.5% cheaper than their previous');
    expect(cardOf('R-SPOKE').querySelector('.mb-rate-down')).not.toBeNull();
  });

  test('an item never bought shows its lowest Items Master rate, called a quote', async () => {
    await open();
    const grip = text(cardOf('Grip'));
    expect(grip).toContain('₹12.00 per Pcs, quoted');
    expect(grip).toContain('Not bought yet · 2 vendors in Items Master');
  });

  test('the search finds an item by a vendor, by its size, or says nothing matched', async () => {
    await open();
    MApp.Rates.onSearch('gupta');
    expect(cards().map(c => c.querySelector('.mb-card-title').textContent)).toEqual(['Maharaja-SEAT']);

    MApp.Rates.onSearch('vendor:mahadev');
    expect(cards().map(c => c.querySelector('.mb-card-title').textContent)).toEqual(['R-SPOKE']);

    MApp.Rates.onSearch('qqqqzzzz');
    expect(cards()).toHaveLength(0);
    expect(text(list())).toContain('No rates found');
  });

  test('with no rate on record anywhere, it says where rates come from', async () => {
    await open([]);
    expect(text(list())).toContain('Rates come from bills, POs and the vendor rates in Items Master.');
  });

  test('a load that fails offers a retry', async () => {
    MApp.Api.call = jest.fn(async () => { throw new Error('No connection.'); });
    await MApp.Rates.open();
    expect(list().querySelector('.mb-state-retry')).not.toBeNull();
  });
});

describe('one item', () => {
  beforeEach(mount);

  async function openItem(name, items) {
    await open(items);
    cardOf(name).click();
  }

  test('a tap opens its vendors, cheapest latest purchase first, beside their Items Master rates', async () => {
    await openItem('Maharaja-SEAT');
    expect(document.getElementById('sheet-rate-item').classList.contains('open')).toBe(true);
    expect(document.getElementById('rate-item-title').textContent).toBe('Maharaja-SEAT');
    expect(text(detail())).toContain('Rates per Pcs, before GST. Vendors are ranked by their latest bill or PO.');

    const vendors = [...detail().querySelectorAll('.mb-rate-vendor')];
    expect(vendors.map(v => v.querySelector('.mb-rate-vendor-name').textContent)).toEqual(['Sharma Traders', 'Gupta & Sons', 'Rana Seats']);

    expect(vendors[0].classList.contains('is-lowest')).toBe(true);
    expect(text(vendors[0])).toContain('₹182.00 Lowest');
    expect(text(vendors[0])).toContain('Latest: Bill 1043 · 12/11/2026 · 2 purchases');
    expect(text(vendors[0])).toContain('Previous ₹175.00 on 01/09/2026 · now ▲ 4.0% dearer');
    expect(text(vendors[0])).toContain('Items Master rate ₹182.00');

    // 195 against 182.
    expect(text(vendors[1])).toContain('₹195.00 +7.1%');
    // Entered a day after the date on the PO: both are shown.
    expect(text(vendors[1])).toContain('Latest: PO 231 · 20/11/2026 · entered 21/11/2026 · 1 purchase');

    expect(text(vendors[2])).toContain('₹201.00');
    expect(text(vendors[2])).toContain('Items Master rate · item saved 05/11/2026');
    expect(text(vendors[2])).toContain('No bill or PO from this vendor yet');
    expect(vendors[2].querySelector('.mb-chip')).toBeNull();
  });

  test('every purchase, newest first, with what was typed on it and the rate that makes', async () => {
    await openItem('R-SPOKE');
    expect(text(detail())).toContain('Rates per Gross (144 Pcs), before GST.');
    const rows = [...detail().querySelectorAll('.mb-rate-row')];
    expect(rows.map(text)).toEqual([
      'Bill 8675 · WeBest Bikes 12/11/2026 300 Gross at ₹112.00 ₹112.00',
      'PO 1321 · Mahadev 12/11/2026 200 Pcs at ₹114.00 ₹16416.00'
    ]);
    expect(text(detail())).toContain('Purchases (2)');
  });

  test('an item never bought says its rates are Items Master\'s', async () => {
    await openItem('Grip');
    expect(detail().querySelectorAll('.mb-rate-row')).toHaveLength(0);
    expect(text(detail())).toContain('No bill or PO for this item yet.');
  });

  test('a name is written as text, never as markup', async () => {
    const odd = { ...GRIP, name: '<img src=x onerror=alert(1)>', vendorNames: '<b>V</b>',
      vendors: [{ ...GRIP.vendors[0], vendor: '<b>V</b>' }] };
    await openItem('<img src=x onerror=alert(1)>', [odd]);
    expect(list().querySelector('img')).toBeNull();
    expect(detail().querySelector('b')).toBeNull();
    expect(detail().textContent).toContain('<b>V</b>');
  });
});

describe('who sees it', () => {
  test.each([
    ['admin', true],
    ['super_admin', true],
    ['user', false]
  ])('%s: offered %s', (role, offered) => {
    mount({ role, tabLevels: null });
    expect(MApp.Shortcuts.available().some(d => d.key === 'rates')).toBe(offered);
    expect(MApp.GlobalSearch.destinations().some(d => d.label === 'Rates')).toBe(offered);
  });

  test('a custom role never, whatever it is granted', () => {
    mount({ role: 'buyer', tabLevels: { itemMaster: 'editor', billLedger: 'editor', financials: 'editor' } });
    expect(MApp.Shortcuts.available().some(d => d.key === 'rates')).toBe(false);
  });
});
