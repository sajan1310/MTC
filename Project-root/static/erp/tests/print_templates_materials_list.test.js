/**
 * PrintTemplates.materialsList -- the Materials List page both shells print
 * (asked 2026-12-12: "make sure the print is on single page just like we
 * did in production bom").
 *
 * One header band, as the Production Sheet's: brand, MATERIALS LIST over
 * the contractor, the date and a LOTS box. Then the tables, tried at denser
 * and denser settings until the page fits; the later settings put a long
 * table into two columns side by side.
 *
 * jsdom does no layout, so offsetHeight is stubbed here: it answers from
 * the markup being measured, which is how each setting is reached.
 */

'use strict';

const fs = require('fs');
const path = require('path');

const read = f => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');

function loadTemplates() {
  // eslint-disable-next-line no-eval
  eval([
    read('api.js').replace(/^const Api = /m, 'global.Api = '),
    read('print-templates.js').replace(/^const PrintTemplates = /m, 'global.PrintTemplates = ')
  ].join('\n'));
}

const line = (itemName, qty, extra = {}) => ({ itemName, size: '', color: '', narration: '', qty, unit: 'Pcs', lots: [], ...extra });

const LIST = {
  date: '2031-03-14',
  dateDisplay: '14/03/2031',
  contractor: 'ramesh kumar',
  lots: [
    { lotNumber: 'LOT-PNT-0041', processName: 'Powder Coating', outputItemName: '20 inch Frame', qty: 60, status: 'Pending' },
    { lotNumber: 'LOT-PNT-0042', processName: 'Powder Coating', outputItemName: '16 inch Frame', qty: 40, status: 'In Progress' }
  ],
  stock: [line('BB---CUP---SET', 12), line('Primer', 2.5, { unit: 'Ltr', narration: 'Grey' })],
  pool: [line('Mudguard', 40, { color: 'Red', unit: '' })],
  other: []
};

const DEPS = { formatNameCase: s => s.replace(/\b\w/g, c => c.toUpperCase()), pageWidthPx: 748, pageHeightPx: 1077 };

const REAL_OFFSET_HEIGHT = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetHeight');
let measured;
let heightOf;
beforeEach(() => {
  document.body.innerHTML = '';
  loadTemplates();
  measured = [];
  heightOf = () => 300;
  Object.defineProperty(HTMLElement.prototype, 'offsetHeight', {
    configurable: true,
    get() {
      measured.push(this.innerHTML);
      return heightOf(this.innerHTML);
    }
  });
});

afterEach(() => {
  Object.defineProperty(HTMLElement.prototype, 'offsetHeight', REAL_OFFSET_HEIGHT);
});

const render = (data = LIST, deps = DEPS) => {
  const holder = document.createElement('div');
  holder.innerHTML = PrintTemplates.materialsList(data, deps);
  return holder;
};
const fontOf = html => Number((html.match(/class="materials-list-page" style="[^"]*?font-size:(\d+)px/) || [])[1]);

test('the header is one band: no address, the contractor beside the title, the lots counted', () => {
  const page = render();
  const text = page.textContent;

  expect(text).toContain('Maharaja Bikes');
  expect(text).toContain('Materials List');
  expect(text).toContain('Ramesh Kumar');
  expect(text).toContain('14/03/2031');
  expect(text).toMatch(/Lots\s*2/);
  expect(text).not.toMatch(/LUDHIANA|Contractor|Date/);
});

test('a logo replaces the company name, at a fixed height', () => {
  const page = render(LIST, { ...DEPS, logo: 'data:image/png;base64,AAAA' });
  const img = page.querySelector('img');

  expect(img.getAttribute('src')).toBe('data:image/png;base64,AAAA');
  expect(img.getAttribute('style')).toContain('height:40px');
  expect(page.textContent).not.toContain('Maharaja Bikes');
});

test('names read as the Production Sheet prints them', () => {
  const page = render();
  // A run of hyphens is a space; a single one keeps a break point after it.
  expect(page.textContent).toContain('BB CUP SET');
  expect(render({ ...LIST, stock: [line('BRUT-BLACK', 1)] }).textContent).toContain('BRUT-\u200BBLACK');
});

test('a list that fits stays at the most generous setting, measured off-screen and cleaned up', () => {
  const html = PrintTemplates.materialsList(LIST, DEPS);

  expect(measured).toHaveLength(1);
  expect(fontOf(html)).toBe(12);
  expect(html).not.toContain('display:grid');
  expect(document.body.children).toHaveLength(0);
});

test('a long list goes into two columns before the type gets small', () => {
  const stock = Array.from({ length: 40 }, (_, i) => line(`Spoke ${i + 1}`, i + 1, { size: '20"' }));
  // Too tall in one column at any size; fits in two.
  heightOf = html => (html.includes('display:grid') ? 900 : 1600);
  const html = PrintTemplates.materialsList({ ...LIST, stock }, DEPS);
  const page = document.createElement('div');
  page.innerHTML = html;

  expect(fontOf(html)).toBe(11);
  const halves = page.querySelectorAll('div[style*="display:grid"] > table');
  expect(halves).toHaveLength(2);
  // Numbered straight on from the left half; the size rides beside the name.
  const firstOf = t => [...t.querySelectorAll('tbody tr')][0].children;
  expect(firstOf(halves[0])[0].textContent).toBe('1');
  expect(firstOf(halves[1])[0].textContent).toBe('21');
  expect(firstOf(halves[1])[1].textContent).toBe('Spoke 21 20"');
  expect(firstOf(halves[1])[2].textContent).toBe('21 Pcs');
  // A short table is never split: the pool's one line stays whole.
  expect(page.textContent).toContain('Warehouse Pool Items (1)');
});

test('a list too long for any setting gets the densest one', () => {
  heightOf = () => 5000;
  const html = PrintTemplates.materialsList(LIST, DEPS);
  expect(fontOf(html)).toBe(8);
  expect(measured.length).toBeGreaterThan(3);
});

test('the page is measured against the page height, less a little slack', () => {
  heightOf = () => 1075;
  // 1075 is under 1077, but not under the slack: the next setting is tried.
  expect(fontOf(PrintTemplates.materialsList(LIST, DEPS))).toBe(8);
  heightOf = () => 1071;
  expect(fontOf(PrintTemplates.materialsList(LIST, DEPS))).toBe(12);
});

test('text is text, never markup', () => {
  const payload = '<img src=x onerror="window.__xss=1">';
  const page = render({ ...LIST, contractor: payload, stock: [line(payload, 1, { narration: payload })] });
  expect(page.querySelector('img')).toBeNull();
  expect(window.__xss).toBeUndefined();
});
