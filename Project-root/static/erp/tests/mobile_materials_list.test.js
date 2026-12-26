/**
 * Materials List on the phone and tablet (MApp.MaterialsList), asked
 * 2026-12-12: "add the materials list to the tablet app too".
 *
 * The server adds the list up (materials_list_service, tested in
 * tests/erp/test_materials_list.py) and PrintTemplates.materialsList lays
 * out the page desktop prints (print_templates_materials_list.test.js).
 * What this file holds is the sheet: it asks for the list once it has a
 * date and a contractor, shows it as a list, and prints, saves or shares
 * that same one-page document -- and Production's Download / print offers
 * it whatever the lot list is showing.
 */

'use strict';

const fs = require('fs');
const path = require('path');

const read = f => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
const VIEWS_HTML = fs.readFileSync(
  path.join(__dirname, '..', '..', '..', 'templates', 'erp', 'partials', 'mobile_views.html'), 'utf8'
);

/** The real sheet markup, so a test cannot pass against a fixture the
 *  template does not contain. */
function sheet(id) {
  const at = VIEWS_HTML.indexOf(`id="${id}"`);
  const open = VIEWS_HTML.lastIndexOf('<div', at);
  return VIEWS_HTML.slice(open, VIEWS_HTML.indexOf('<!--', at));
}

function mount() {
  jest.resetModules();
  global.fetch = jest.fn();
  document.body.innerHTML = `
    <div id="mapp-sheet-backdrop"></div>
    ${sheet('sheet-materials-list')}
    <div id="print-bulk-container" class="print-container" style="display:none;"><div id="print-bulk-body"></div></div>
    <div class="mb-toast-stack" id="mapp-toast-stack"></div>`;
  // eslint-disable-next-line no-eval
  eval([
    read('api.js').replace(/^const Api = /m, 'global.Api = '),
    'global.dateToInputValue = dateToInputValue;'
  ].join('\n'));
  // eslint-disable-next-line no-eval
  eval(read('print-templates.js').replace(/^const PrintTemplates = /m, 'global.PrintTemplates = '));
  global.PO_STATUS = Object.freeze({ ISSUED: 'PO Issued', PARTIAL: 'Partially Received', COMPLETED: 'Completed', CANCELLED: 'Cancelled' });
  // eslint-disable-next-line no-eval
  eval(read('mobile.js').replace(/^const MApp = /m, 'global.MApp = '));
  MApp.Sheet._stack = [];
}

const flush = () => new Promise(resolve => setTimeout(resolve, 0));

const LIST = {
  date: '2031-03-14',
  dateDisplay: '14/03/2031',
  contractor: 'Ramesh Kumar',
  lots: [
    { rowIdx: 1, lotNumber: 'LOT-PNT-0041', processName: 'Powder Coating', outputItemName: '20 inch Frame', qty: 60, status: 'Pending' }
  ],
  stock: [{ itemName: 'Primer', size: '', color: '', narration: 'Grey', qty: 12.5, unit: 'Ltr', lots: ['LOT-PNT-0041'] }],
  pool: [{ itemName: 'Mudguard', size: '20 inch', color: '', bucket: 'Red', narration: '', qty: 40, unit: '', lots: ['LOT-PNT-0041'] }],
  other: []
};

let fresh;
let picker;
function stub({ reply = { success: true, data: LIST }, pick = 'Ramesh Kumar' } = {}) {
  fresh = [];
  Api.callFresh = jest.fn(async (...args) => { fresh.push(args); return reply; });
  MApp.Api.call = jest.fn(async method => (method === 'getContractorsData'
    ? { success: true, data: [{ contractorName: 'Anil' }, { contractorName: 'Ramesh Kumar' }] }
    : { success: true, data: [] }));
  picker = null;
  MApp.Picker.open = jest.fn(async opts => {
    picker = opts;
    return opts.items.find(i => i.value === pick) || null;
  });
}

const body = () => document.getElementById('materials-list-body');
const printBtn = () => document.getElementById('materials-list-print-btn');
const dateBox = () => document.getElementById('materials-list-date');

beforeEach(() => {
  mount();
  MApp.Production.lots = [
    { assignedTo: 'RAMESH KUMAR', dateRaw: '2031-03-14', status: 'Pending' },
    { assignedTo: 'Ramesh Kumar', dateRaw: '2031-03-14', status: 'In Progress' },
    { assignedTo: 'Suresh (temp)', dateRaw: '2031-03-13', status: 'Pending' },
    { assignedTo: 'Anil', dateRaw: '2031-03-14', status: 'Cancelled' }
  ];
});

test("it opens on today's date and asks nothing until it has a contractor", async () => {
  stub();
  await MApp.MaterialsList.open();

  expect(MApp.Sheet.isOpen('sheet-materials-list')).toBe(true);
  expect(dateBox().value).toBe(MApp.Util.todayInputValue());
  expect(fresh).toEqual([]);
  expect(printBtn().disabled).toBe(true);
  expect(body().textContent).toContain('Pick a date and a contractor');
});

test('the picker offers everyone once, those with lots that day first, and picking one loads the list', async () => {
  stub();
  await MApp.MaterialsList.open();
  dateBox().value = '2031-03-14';
  await MApp.MaterialsList.pickContractor();
  await flush();

  // Contractors, and a lot's own name that is not one; the same name in
  // another case once. A cancelled lot does not count.
  expect(picker.items.map(i => i.value)).toEqual(['Ramesh Kumar', 'Anil', 'Suresh (temp)']);
  expect(picker.items[0].sublabel).toBe('2 lots on this date');
  expect(picker.items[1].sublabel).toBe('');
  expect(picker.allowCustom).toBe(true);

  expect(fresh).toEqual([['getMaterialsList', '2031-03-14', 'Ramesh Kumar']]);
  expect(document.getElementById('materials-list-contractor').classList.contains('mb-placeholder')).toBe(false);
  const text = body().textContent;
  expect(text).toContain('LOT-PNT-0041');
  expect(text).toMatch(/Stock Items \(1\)[\s\S]*Primer[\s\S]*Grey[\s\S]*12\.5 Ltr/);
  expect(text).toMatch(/Warehouse Pool Items \(1\)[\s\S]*Mudguard[\s\S]*20 inch · Red[\s\S]*40/);
  expect(text).not.toContain('Other Items');
  expect(printBtn().disabled).toBe(false);
});

test('coloured items are listed as the page groups them: the item and its total, then a line per colour', async () => {
  const at = (color, qty, extra = {}) => ({
    itemName: 'Pocket Side Flap', row: 'Pocket Side Flap', size: '', color, bucket: '', tag: '',
    narration: '', qty, unit: 'Pcs', lots: ['LOT-PNT-0041'], ...extra
  });
  stub({ reply: { success: true, data: { ...LIST,
    stock: [LIST.stock[0], at('BLUE-SKY BLUE / BCP', 10, { tag: 'WHITE' }), at('RED-BLACK / BCP', 12, { tag: 'BLACK' })] } } });
  await MApp.MaterialsList.open();
  dateBox().value = '2031-03-14';
  await MApp.MaterialsList.pickContractor();
  await flush();

  // Two rows: Primer, and the flap in both colours.
  expect(body().textContent).toContain('Stock Items (2)');
  const rows = [...body().querySelectorAll('.mb-matlist-row')]
    .map(r => [r.classList.contains('mb-matlist-colour'), r.textContent.replace(/\s+/g, ' ').trim()]);
  const flap = rows.findIndex(([, text]) => text.startsWith('Pocket Side Flap'));
  expect(rows.slice(flap, flap + 3)).toEqual([
    [false, 'Pocket Side Flap 22 Pcs'],
    [true, 'BLUE-SKY BLUE / BCP (WHITE) 10 Pcs'],
    [true, 'RED-BLACK / BCP (BLACK) 12 Pcs']
  ]);
});

test('an item every colour shares sits with its colours under Common, and two units total each', async () => {
  const at = (color, qty, extra = {}) => ({
    itemName: 'RIM---BLACK', row: 'RIM---BLACK', size: '20 inch', color, bucket: '', tag: '',
    narration: '', qty, unit: 'Pcs', lots: ['LOT-PNT-0041'], ...extra
  });
  stub({ reply: { success: true, data: { ...LIST, pool: [],
    stock: [at('', 80), at('Black', 6), at('Red', 2, { unit: 'Set' })] } } });
  await MApp.MaterialsList.open();
  dateBox().value = '2031-03-14';
  await MApp.MaterialsList.pickContractor();
  await flush();

  expect(body().textContent).toContain('Stock Items (1)');
  const rows = [...body().querySelectorAll('.mb-matlist-row')]
    .map(r => r.textContent.replace(/\s+/g, ' ').trim())
    .filter(text => !text.startsWith('LOT-'));
  expect(rows).toEqual(['RIM---BLACK20 inch 86 Pcs + 2 Set', 'Common 80 Pcs', 'Black 6 Pcs', 'Red 2 Set']);
});

test('the page it prints is not shrunk by the wide-table density tiers: it fits itself', () => {
  const colours = Array.from({ length: 9 }, (_, i) => `Colour ${i + 1}`);
  const stock = colours.map(color => ({
    itemName: 'Grip', row: 'Grip', size: '', color, bucket: '', tag: '', narration: '',
    qty: 4, unit: 'Pcs', lots: ['LOT-PNT-0041']
  }));
  const html = MApp.MaterialsList.pageHtml({ ...LIST, stock });
  expect(html).toContain('data-fits-itself');
  expect(MApp.Print.fitDensityFor(html)).toBe('');
  // Any other wide table still gets its tier.
  const wide = `<table><tr>${colours.map(c => `<td>${c}</td>`).join('')}<td>x</td><td>y</td></tr></table>`;
  expect(MApp.Print.fitDensityFor(wide)).toBe('print-fit-compact');
});

test('changing the date asks again', async () => {
  stub();
  await MApp.MaterialsList.open();
  dateBox().value = '2031-03-14';
  await MApp.MaterialsList.pickContractor();
  await flush();
  dateBox().value = '2031-03-15';
  dateBox().dispatchEvent(new Event('change'));
  await flush();

  expect(fresh.map(c => c[1])).toEqual(['2031-03-14', '2031-03-15']);
});

test('a day with no lots says so and offers nothing to print', async () => {
  stub({ reply: { success: true, data: { ...LIST, lots: [], stock: [], pool: [] } } });
  await MApp.MaterialsList.open();
  dateBox().value = '2031-03-14';
  await MApp.MaterialsList.pickContractor();
  await flush();

  expect(body().textContent).toContain('No production lots for');
  expect(body().textContent).toContain('on 14/03/2031');
  expect(printBtn().disabled).toBe(true);
});

test('Print / PDF / Share is the one-page document desktop prints, named as desktop names it', async () => {
  stub();
  await MApp.MaterialsList.open();
  dateBox().value = '2031-03-14';
  await MApp.MaterialsList.pickContractor();
  await flush();
  const choose = jest.spyOn(MApp.Print, 'chooseAction').mockImplementation(async () => {});
  MApp.MaterialsList.print();

  const opts = choose.mock.calls[0][0];
  expect(opts.containerId).toBe('print-bulk-container');
  expect(opts.filename).toBe('MAT_RameshKumar_310314');
  expect(opts.onePage).toBe(true);

  await opts.populate();
  const page = document.getElementById('print-bulk-body');
  expect(page.textContent).toContain('Materials List');
  expect(page.textContent).toContain('Warehouse Pool Items');
  expect(page.textContent).not.toContain('LUDHIANA');
  expect(page.querySelector('.materials-list-page')).not.toBeNull();
  // The page keeps the cell sizes it was fitted to one page with.
  expect(document.getElementById('print-bulk-container').classList.contains('print-cells-own')).toBe(true);
});

test("Production's Download / print offers it, even with no lots on screen", async () => {
  stub();
  MApp.Production.filtered = [];
  const open = jest.spyOn(MApp.MaterialsList, 'open').mockImplementation(async () => {});
  MApp.Picker.open = jest.fn(async opts => {
    picker = opts;
    return opts.items.find(i => i.value === 'materials');
  });
  await MApp.Production.printMenu();

  expect(picker.items.map(i => i.value)).toEqual(['materials']);
  expect(open).toHaveBeenCalled();
});

test('it is reachable from search, the shortcuts and the drawer, for whoever has Production', () => {
  expect(MApp.Shortcuts.destination('materialsList').needs).toBe('productionTab');
  expect(MApp.GlobalSearch.DESTINATIONS.find(d => d.label === 'Materials List').needs).toBe('productionTab');
  const production = MApp.Drawer.GROUPS.find(g => g.key === 'production');
  expect(production.items.map(i => i.dest)).toContain('materialsList');
  // Ported: no longer on the "do this at a desk" list.
  expect(MApp.Handoff.CAPABILITIES.some(c => (c.methods || []).includes('getMaterialsList'))).toBe(false);
});
