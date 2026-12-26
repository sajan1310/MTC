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
 * Coloured items print as matrices, as the Production Sheet's Per-Color
 * Components (asked 2026-12-12): a row per item, a column per lot colour,
 * the tag under each quantity, a total per row. The server names the rows
 * and tags (tests/erp/test_materials_list.py); this lays them out.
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

const line = (itemName, qty, extra = {}) => ({ itemName, size: '', color: '', bucket: '', narration: '', qty, unit: 'Pcs', lots: [], ...extra });
// A coloured line, as the server sends it: its colour is its matrix column.
const cell = (row, color, qty, extra = {}) => line(row, qty, { row, color, tag: '', lots: ['LOT-PNT-0041'], ...extra });
const ZWSP = String.fromCharCode(0x200b);

const LIST = {
  date: '2031-03-14',
  dateDisplay: '14/03/2031',
  contractor: 'ramesh kumar',
  lots: [
    { lotNumber: 'LOT-PNT-0041', processName: 'Powder Coating', outputItemName: '20 inch Frame', qty: 60, status: 'Pending' },
    { lotNumber: 'LOT-PNT-0042', processName: 'Powder Coating', outputItemName: '16 inch Frame', qty: 40, status: 'In Progress' }
  ],
  stock: [line('BB---CUP---SET', 12), line('Primer', 2.5, { unit: 'Ltr', narration: 'Grey' })],
  pool: [line('Mudguard', 40, { bucket: 'Red', unit: '' })],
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
// The page's own size, from the markup or from a parsed copy of it (which
// writes the marker back as data-fits-itself="").
const fontOf = html => Number((html.match(/class="materials-list-page"[^>]*? style="[^"]*?font-size:(\d+)px/) || [])[1]);

test('the header is one band: no address, the contractor beside the title, the lots counted', () => {
  const page = render();
  const text = page.textContent;

  expect(text).toContain('Maharaja Bikes');
  expect(text).toContain('Materials List');
  expect(text).toContain('Ramesh Kumar');
  expect(text).toContain('14/03/2031');
  expect(text).toMatch(/Lots\s*2/);
  // The band itself: Date is the sign-off's, at the foot of the page.
  const band = page.querySelector('.materials-list-page').firstElementChild.textContent;
  expect(band).not.toMatch(/LUDHIANA|Contractor|Date/);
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
  expect(render({ ...LIST, stock: [line('BRUT-BLACK', 1)] }).textContent).toContain('BRUT-' + ZWSP + 'BLACK');
});

test('a list that fits stays at the most generous setting, measured off-screen and cleaned up', () => {
  const html = PrintTemplates.materialsList(LIST, DEPS);

  expect(measured).toHaveLength(1);
  // 35% larger than it first printed (2026-12-14: "very small to read").
  expect(fontOf(html)).toBe(18);
  // The print paths' density tiers leave a page marked so alone.
  expect(html).toContain('class="materials-list-page" data-fits-itself');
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

  expect(fontOf(html)).toBe(18);
  const halves = page.querySelectorAll('div[style*="display:grid"] > table');
  expect(halves).toHaveLength(2);
  // Numbered straight on from the left half; the size rides beside the name.
  const firstOf = t => [...t.querySelectorAll('tbody tr')][0].children;
  expect(firstOf(halves[0])[0].textContent).toBe('1');
  expect(firstOf(halves[1])[0].textContent).toBe('21');
  expect(firstOf(halves[1])[1].textContent).toBe('Spoke 21 20"');
  expect(firstOf(halves[1])[2].textContent).toBe('21\u00a0Pcs');
  // A short table is never split: the pool's one line stays whole.
  expect(page.textContent).toContain('Warehouse Pool Items (1)');
});

test('a list too long for one page takes the fewest pages, at the largest type that needs no more', () => {
  // Three pages at 18 and 16px, two from 15px down: 15px, not the smallest.
  const pagesAt = { 18: 3000, 16: 2500, 15: 2000, 14: 2000, 12: 1500, 11: 1500 };
  heightOf = html => pagesAt[fontOf(html)];
  const html = PrintTemplates.materialsList(LIST, DEPS);
  expect(fontOf(html)).toBe(15);
  // Every setting was tried: none fitted one page.
  expect(measured).toHaveLength(8);
  // The smallest type is 11px, no longer 8px.
  heightOf = () => 5000;
  expect(fontOf(PrintTemplates.materialsList(LIST, DEPS))).toBe(18);
});

test('the page is measured against the page height, less a little slack', () => {
  // 1075 is under 1077, but not under the slack: the next setting is tried.
  heightOf = html => (fontOf(html) === 18 ? 1075 : 1071);
  expect(fontOf(PrintTemplates.materialsList(LIST, DEPS))).toBe(16);
  heightOf = () => 1071;
  expect(fontOf(PrintTemplates.materialsList(LIST, DEPS))).toBe(18);
});

test('text is text, never markup', () => {
  const payload = '<img src=x onerror="window.__xss=1">';
  const page = render({ ...LIST, contractor: payload, stock: [line(payload, 1, { narration: payload })] });
  expect(page.querySelector('img')).toBeNull();
  expect(window.__xss).toBeUndefined();
});

// ── Colour matrices ───────────────────────────────────────────────────

const tables = page => [...page.querySelectorAll('table')];
const heads = t => [...t.querySelectorAll('thead th')].map(th => th.textContent.replace(new RegExp(ZWSP, 'g'), ''));
// [ \t\r\n], not \s: \s also matches the no-break space a quantity keeps its unit with.
const body = t => [...t.querySelectorAll('tbody tr')].map(tr => [...tr.children].map(td => td.textContent.replace(/[ \t\r\n]+/g, ' ').trim()));
const NBSP = String.fromCharCode(0xa0);

test('coloured items print as a matrix: a column per colour, the tag under each quantity, a total per row', () => {
  const page = render({
    ...LIST,
    stock: [
      line('Spoke', 300),
      cell('Pocket Side Flap', 'BLUE-SKY BLUE / BCP', 10, { itemName: 'Pocket Side Flap WHITE', tag: 'WHITE' }),
      cell('Pocket Side Flap', 'RED-BLACK / BCP', 10, { itemName: 'Pocket Side Flap BLACK', tag: 'BLACK' }),
      cell('Seat WHITE', 'BLUE-SKY BLUE / BCP', 10),
      cell('Seat WHITE', 'RED-BLACK / BCP', 12)
    ],
    pool: [
      cell('Fitted Frame', 'BLUE-SKY BLUE / BCP', 10, { bucket: 'Blue', tag: 'Blue', unit: '' }),
      cell('Fitted Frame', 'RED-BLACK / BCP', 10, { bucket: 'Red', tag: 'Red', unit: '' })
    ]
  });
  const all = tables(page);
  // Lots, the Stock list (COMMON items, first), the Stock matrix, the pool matrix.
  expect(all).toHaveLength(4);
  expect(body(all[1])).toEqual([['1', 'Spoke', '300', 'Pcs', '']]);

  expect(heads(all[2])).toEqual(['Item', 'BLUE-SKY BLUE / BCP', 'RED-BLACK / BCP', 'Total']);
  expect(body(all[2])).toEqual([
    ['Pocket Side Flap', `10${NBSP}Pcs(WHITE)`, `10${NBSP}Pcs(BLACK)`, `20${NBSP}Pcs`],
    ['Seat WHITE', `10${NBSP}Pcs`, `12${NBSP}Pcs`, `22${NBSP}Pcs`]
  ]);
  // A colour heading may break after its hyphens and slashes.
  expect(all[2].querySelectorAll('thead th')[1].textContent).toBe(`BLUE-${ZWSP}SKY BLUE /${ZWSP} BCP`);
  // A pool cell is tagged with the bucket it draws on.
  expect(body(all[3])).toEqual([['Fitted Frame', '10(Blue)', '10(Red)', '20']]);
  // Rows are counted with the list's lines.
  expect(page.textContent).toContain('Stock Items (3)');
  expect(page.textContent).toContain('Warehouse Pool Items (1)');
});

test('colours that never share an item get tables of their own; one item using both joins them, lot by lot', () => {
  const lots = [{ lotNumber: 'LOT-B', qty: 1 }, { lotNumber: 'LOT-A', qty: 1 }];
  const apart = [
    cell('Seat', 'Red', 1, { lots: ['LOT-A'] }), cell('Seat', 'Blue', 1, { lots: ['LOT-A'] }),
    cell('Kid Seat', 'Green', 1, { lots: ['LOT-B'] }), cell('Kid Seat', 'Yellow', 1, { lots: ['LOT-B'] })
  ];
  let all = tables(render({ ...LIST, lots, stock: apart, pool: [] }));
  // LOT-B is first in the list, so its matrix is.
  expect(all.slice(1).map(heads)).toEqual([
    ['Item', 'Green', 'Yellow', 'Total'],
    ['Item', 'Blue', 'Red', 'Total']
  ]);

  // A grip in every colour ties both lots' colours into one matrix; LOT-B
  // comes first in the list, so its colours lead.
  const tied = [...apart, ...['Red', 'Blue', 'Green', 'Yellow'].map(c =>
    cell('Grip', c, 2, { lots: [c === 'Red' || c === 'Blue' ? 'LOT-A' : 'LOT-B'] }))];
  all = tables(render({ ...LIST, lots, stock: tied, pool: [] }));
  expect(all.slice(1).map(heads)).toEqual([['Item', 'Green', 'Yellow', 'Blue', 'Red', 'Total']]);
  expect(body(all[1]).map(r => r[0])).toEqual(['Seat', 'Kid Seat', 'Grip']);
  expect(body(all[1])[0]).toEqual(['Seat', '–', '–', `1${NBSP}Pcs`, `1${NBSP}Pcs`, `2${NBSP}Pcs`]);
});

test('a matrix of one colour has no total, and a row in two units totals each unit', () => {
  const page = render({
    ...LIST,
    stock: [
      cell('Primer', 'Red', 2, { unit: 'Ltr' }),
      cell('Grip', 'Red', 4), cell('Grip', 'Blue', 1, { unit: 'Dozen' }),
      cell('Bell', 'Green', 3)
    ],
    pool: []
  });
  const all = tables(page);
  const byHead = h => all.find(t => heads(t).join('|') === h);
  expect(body(byHead('Item|Green'))).toEqual([['Bell', `3${NBSP}Pcs`]]);
  const redBlue = byHead('Item|Blue|Red|Total');
  // Rows keep the server's order (it sorts them).
  expect(body(redBlue)).toEqual([
    ['Primer', '–', `2${NBSP}Ltr`, `2${NBSP}Ltr`],
    ['Grip', `1${NBSP}Dozen`, `4${NBSP}Pcs`, `4${NBSP}Pcs1${NBSP}Dozen`]
  ]);
  // One under the other, in the order the units come.
  const gripTotal = [...redBlue.querySelectorAll('tbody tr')][1].lastElementChild.innerHTML;
  expect(gripTotal).toContain('4&nbsp;Pcs<br>1&nbsp;Dozen');
});

test('more colours than the type allows split a matrix; a split row prints its total once, the tables before point down', () => {
  const colours = Array.from({ length: 12 }, (_, i) => `Colour ${String(i + 1).padStart(2, '0')}`);
  const stock = [...colours.map(c => cell('Grip', c, 6)), cell('Bell', 'Colour 01', 1)];
  // At 18px a table carries five colours: twelve go into three tables of four.
  const all = tables(render({ ...LIST, stock, pool: [] })).slice(1);

  expect(all.map(t => heads(t).length)).toEqual([6, 6, 6]);
  expect(heads(all[0]).slice(1, 3)).toEqual(['Colour 01', 'Colour 02']);
  expect(heads(all[1])[1]).toBe('Colour 05');
  expect(heads(all[2])[1]).toBe('Colour 09');
  // Bell is only in the first table, so its total is there; Grip's is in the last.
  expect(body(all[0]).map(r => [r[0], r[5]])).toEqual([['Grip', '↓'], ['Bell', `1${NBSP}Pcs`]]);
  expect(body(all[1]).map(r => [r[0], r[5]])).toEqual([['Grip', '↓']]);
  expect(body(all[2]).map(r => [r[0], r[5]])).toEqual([['Grip', `72${NBSP}Pcs`]]);
});

test('once the page needs the room, narrow things sit side by side: a short list beside a small matrix', () => {
  const pool = [
    line('Chain Guard', 18),
    cell('Kid Frame', 'Red', 8, { tag: 'Red' }), cell('Kid Frame', 'Blue', 8, { tag: 'Blue' }),
    ...['A', 'B', 'C', 'D'].map(c => cell('Big Frame', c, 10))
  ];
  heightOf = html => (html.includes('display:grid') ? 900 : 1600);
  const html = PrintTemplates.materialsList({ ...LIST, pool }, DEPS);
  const page = document.createElement('div');
  page.innerHTML = html;

  const grids = [...page.querySelectorAll('div[style*="display:grid"]')];
  expect(grids).toHaveLength(1);
  const [left, right] = [...grids[0].children];
  expect(body(left)).toEqual([['1', 'Chain Guard', `18${NBSP}Pcs`, '']]);
  expect(heads(right)).toEqual(['Item', 'Blue', 'Red', 'Total']);
  // Four colours are too many for half the page: full width, on its own.
  const big = tables(page).find(t => heads(t).includes('A'));
  expect(big.closest('div[style*="display:grid"]')).toBeNull();
  // With room to spare, nothing is paired.
  heightOf = () => 300;
  expect(PrintTemplates.materialsList({ ...LIST, pool }, DEPS)).not.toContain('display:grid');
});

test('materialsListParts is the page\'s grouping, for the tablet\'s list too', () => {
  const parts = PrintTemplates.materialsListParts([
    line('Spoke', 300),
    cell('Seat', 'Red', 2), cell('Seat', 'Red', 1, { unit: 'Set' }), cell('seat', 'BLUE', 3),
    cell('Seat', 'blue', 4, { size: '20 inch' })
  ], LIST.lots);
  expect(parts.flat.map(l => l.itemName)).toEqual(['Spoke']);
  expect(parts.matrices).toHaveLength(1);
  const [m] = parts.matrices;
  // Colours and rows match whatever their case; each keeps its first spelling.
  expect(m.columns).toEqual([{ key: 'blue', label: 'BLUE' }, { key: 'red', label: 'Red' }]);
  expect(m.rows.map(r => [r.name, r.size, r.total, r.totals])).toEqual([
    ['Seat', '', null, [{ qty: 5, unit: 'Pcs' }, { qty: 1, unit: 'Set' }]],
    ['Seat', '20 inch', { qty: 4, unit: 'Pcs' }, [{ qty: 4, unit: 'Pcs' }]]
  ]);
  // One colour holding the item in two units keeps both.
  expect(m.rows[0].cells.get('red').map(l => l.unit)).toEqual(['Pcs', 'Set']);
});

// ── Checked against (2026-12-26: "inspector will be asked to check the
// materials from this list") ──────────────────────────────────────────

test('an item every colour shares and also has a matrix row goes into that row, under Common', () => {
  // Mohan, 26 Dec: one lot's rims are COMMON, another's Black.
  const lots = [{ lotNumber: 'LOT-RF20-0108' }, { lotNumber: 'LOT-RF20ZB-0029' }];
  const parts = PrintTemplates.materialsListParts([
    line('RIM---BLACK', 80, { size: '20 inch', lots: ['LOT-RF20ZB-0029'] }),
    line('Spoke', 300),
    cell('RIM---BLACK', 'Black', 6, { size: '20 inch', lots: ['LOT-RF20-0108'] }),
    cell('RIM---BLACK', 'Black', 120, { size: '14 inch', lots: ['LOT-RF20-0108'] })
  ], lots);
  // The rim is in one place; the spoke, which no colour uses, stays listed.
  expect(parts.flat.map(l => l.itemName)).toEqual(['Spoke']);
  const [m] = parts.matrices;
  expect(m.columns).toEqual([{ key: '', label: 'Common' }, { key: 'black', label: 'Black' }]);
  expect(m.rows.map(r => [r.size, r.total])).toEqual([
    ['20 inch', { qty: 86, unit: 'Pcs' }],
    ['14 inch', { qty: 120, unit: 'Pcs' }]
  ]);
  expect(m.rows[0].cells.get('')[0].qty).toBe(80);

  // Printed: one matrix with a Common column, and the row's total.
  const all = tables(render({ ...LIST, lots, stock: [
    line('RIM---BLACK', 80, { size: '20 inch', lots: ['LOT-RF20ZB-0029'] }),
    cell('RIM---BLACK', 'Black', 6, { size: '20 inch', lots: ['LOT-RF20-0108'] })
  ], pool: [] }));
  expect(heads(all[1])).toEqual(['Item', 'Common', 'Black', 'Total']);
  expect(body(all[1])).toEqual([['RIM BLACK 20 inch', `80${NBSP}Pcs`, `6${NBSP}Pcs`, `86${NBSP}Pcs`]]);
});

test('Common ties no colours together: each matrix with such a row gets its own Common column', () => {
  const parts = PrintTemplates.materialsListParts([
    line('Grip', 5), line('Bell', 2),
    cell('Grip', 'Red', 1), cell('Bell', 'Green', 1)
  ], LIST.lots);
  expect(parts.flat).toEqual([]);
  expect(parts.matrices.map(m => m.columns.map(c => c.label))).toEqual([['Common', 'Red'], ['Common', 'Green']]);
});

test('a frame-and-rim colour prints under its frame colour when that is a column too', () => {
  // Anil, 22 Dec: the 14 and 20 inch lots are "Blue-White / Black", the 16
  // inch lot "Blue-White"; the same seat was 25 in one column, 10 in another.
  const parts = PrintTemplates.materialsListParts([
    cell('Seat', 'Blue-White / Black', 25, { itemName: 'Seat BLUE-WHITE', tag: 'BLUE-WHITE', lots: ['LOT-PNT-0041'] }),
    cell('Seat', 'Blue-White', 10, { itemName: 'Seat BLUE-WHITE', tag: 'BLUE-WHITE', lots: ['LOT-PNT-0042'] }),
    cell('Seat', 'Red-White / Black', 25, { itemName: 'Seat RED-WHITE', tag: 'RED-WHITE', lots: ['LOT-PNT-0041'] }),
    cell('Fitted Frame', 'Blue-White / Black', 15, { bucket: 'Blue-White / Black', tag: 'Blue-White / Black' })
  ], LIST.lots);
  const [m] = parts.matrices;
  expect(m.columns.map(c => c.label)).toEqual(['Blue-White', 'Red-White / Black']);
  const [seat, frame] = m.rows;
  // One seat, one line: added up, both lots named; its tag only repeated
  // the column, so it is left off.
  expect(seat.cells.get('blue-white')).toEqual([
    expect.objectContaining({ qty: 35, tag: '', lots: ['LOT-PNT-0041', 'LOT-PNT-0042'] })
  ]);
  expect(seat.cells.get('red-white / black')[0].tag).toBe('RED-WHITE');
  // A pool cell still says which bucket it draws on.
  expect(frame.cells.get('blue-white')[0].tag).toBe('Blue-White / Black');

  // With no plain frame colour, the rims tell the columns apart.
  const apart = PrintTemplates.materialsListParts([
    cell('Seat', 'Blue-White / Black', 5), cell('Seat', 'Blue-White / Grey', 5)
  ], LIST.lots);
  expect(apart.matrices[0].columns.map(c => c.label)).toEqual(['Blue-White / Black', 'Blue-White / Grey']);
  // "B/T Green" is one colour, not a frame and a rim.
  const bt = PrintTemplates.materialsListParts([cell('Seat', 'B/T Green', 5), cell('Seat', 'B', 5)], LIST.lots);
  expect(bt.matrices[0].columns.map(c => c.label)).toEqual(['B', 'B/T Green']);
});

test('a tag that only repeats its column is left off', () => {
  const page = render({ ...LIST, stock: [], pool: [
    cell('Fitted Rim 16 inch', 'Black', 24, { bucket: 'Black', tag: 'Black' }),
    cell('Fitted Rim 16 inch', 'Blue', 4, { bucket: 'Black', tag: 'Black' })
  ] });
  expect(body(tables(page)[1])).toEqual([['Fitted Rim 16 inch', `24${NBSP}Pcs`, `4${NBSP}Pcs(Black)`, `28${NBSP}Pcs`]]);
});

test('every quantity has a box to tick, and the page ends with who checked it', () => {
  const page = render({
    ...LIST,
    stock: [line('Spoke', 300), cell('Seat', 'Red', 2), cell('Seat', 'Blue', 3)],
    pool: [line('Mudguard', 40, { bucket: 'Red', unit: '' })]
  });
  const boxes = page.querySelectorAll('span[style*="border:1.5px solid"]');
  // Spoke, the two seat cells and the mudguard; never a total.
  expect(boxes).toHaveLength(4);
  const all = tables(page);
  expect(heads(all[1]).at(-1)).toBe('✓');
  expect([...all[2].querySelectorAll('tbody td')].at(-1).querySelector('span[style*="border:1.5px"]')).toBeNull();
  const foot = page.querySelector('.materials-list-page').lastElementChild;
  expect([...foot.children].map(c => c.textContent.trim())).toEqual(['Checked by', 'Signature', 'Date']);
});
