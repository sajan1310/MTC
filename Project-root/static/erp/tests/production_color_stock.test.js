/**
 * The per-colour tables of the Create / Edit Lot form show, under every
 * quantity, what that cell's source holds (../production.js,
 * refreshColorStock). An Item row shows the Stock page's figure; a Pool row
 * shows the Warehouse Pool bucket the save draws from.
 *
 * The figure turns red when it is below zero, or when it can't cover what
 * the whole lot needs from that source, all colours and tables together.
 * A lot takes its materials only once it is Completed. So for a Completed
 * lot being edited, the figure is already after that lot, and only a need
 * above what the lot used before can be short.
 */

'use strict';

const fs = require('fs');
const path = require('path');

const HTML_ESCAPE_MAP = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const PARTIAL = path.join(__dirname, '..', '..', '..', 'templates', 'erp', 'partials', 'production.html');

const STOCK = [
  { name: 'SCOOBY-STICKER-Backrest Red-Blue', size: 'GENERAL', currentStock: 240 },
  { name: 'SCOOBY-STICKER-Backrest Pink-Purple', size: 'GENERAL', currentStock: 30 },
  { name: 'Chain Cover Bolt', size: '', currentStock: 80 },
  { name: 'Chain Cover Bolt', size: '20 inch', currentStock: 5 },
  { name: 'Spoke', size: '20 inch', currentStock: 20 },
];

const POOL_ROWS = [
  { outputItemName: 'Mudguard 20', color: 'Blue', availableQty: 30, productTag: '' },
  { outputItemName: 'Mudguard 20', color: 'Red', availableQty: 0, productTag: '' },
  { outputItemName: 'Mudguard 20', color: 'Black', availableQty: -4, productTag: '' },
  // Reserved to a product: not drawable.
  { outputItemName: 'Mudguard 20', color: 'Blue', availableQty: 500, productTag: 'PRD-1' },
];

const pieces = unit => (String(unit).toLowerCase() === 'dozen' ? 12 : 1);

function mount() {
  document.body.innerHTML = fs.readFileSync(PARTIAL, 'utf8');

  global.escapeHtml = value => String(value).replace(/[&<>"']/g, ch => HTML_ESCAPE_MAP[ch]);
  global.toNumber = (value, fallback = 0) => {
    const n = Number(value);
    return Number.isFinite(n) ? n : fallback;
  };
  global.$ = (sel, root = document) => root.querySelector(sel);
  global.$$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
  global.formatCurrency = v => String(v);
  global.todayIso = () => '2026-01-01';
  global.parseRecordDate = () => 0;

  global.App = {
    State: { globalItems: [], globalColors: [], globalProcesses: [], globalProduction: [], globalStock: [] },
    Utils: {
      sameText: (a, b) => String(a ?? '').trim().toLowerCase() === String(b ?? '').trim().toLowerCase(),
      sameColor(a, b) { return this.sameText(a, b); },
      isCommonColorGroup: g => String(g ?? '').trim().toUpperCase() === 'COMMON',
      showToast: () => {},
      findItemRecord: () => null,
      // The unit's pieces over the Base Unit's: Dozen is 12, any other 1.
      baseUnitsPer: (unit, item) => pieces(unit) / pieces(item?.baseUnit),
      poolUnitItem: () => ({ baseUnit: 'Pcs' }),
    },
  };

  const code = fs.readFileSync(path.join(__dirname, '..', 'production.js'), 'utf8');
  eval(code);
}

function loadStock() {
  App.Production._colorStockData = {
    stock: STOCK,
    poolAvail: App.Production._poolAvailByItemColor(POOL_ROWS),
  };
}

function plainRow(colors, { itemName, size = '', sourceType = 'ITEM', poolColor = '', qty = {} }) {
  colors.forEach(c => App.Production.addMatrixColorColumn(c));
  const row = App.Production.addMatrixItemRow({ itemName, size, narration: '', sourceType, poolColor });
  Object.entries(qty).forEach(([color, value]) => {
    row.children[App.Production.getMatrixColumnIndex(color)].querySelector('.matrix-qty').value = String(value);
  });
  return row;
}

function mergedRow(colors, displayName, size, cellsByColor) {
  colors.forEach(c => App.Production.addMatrixColorColumn(c));
  const row = App.Production.addMergedMatrixRow({ itemName: displayName, size, sourceType: 'ITEM' });
  Object.entries(cellsByColor).forEach(([color, { itemName, qty }]) => {
    const cell = row.children[App.Production.getMatrixColumnIndex(color)];
    App.Production._setMergedCellItem(cell, { itemName, size, sourceType: 'ITEM' }, qty);
  });
  return row;
}

function cellOf(row, color) {
  return row.children[App.Production.getMatrixColumnIndex(color)];
}

function stockLine(cell) {
  return cell.querySelector('.matrix-stock');
}

const isRed = el => el.classList.contains('text-danger');

describe('Per-Color Components: stock under each quantity', () => {
  beforeEach(() => {
    mount();
    loadStock();
  });

  test('an Item row shows the Stock page figure in every colour it can be used in', () => {
    const row = plainRow(['Red', 'Blue'], { itemName: 'Chain Cover Bolt', qty: { Red: 20, Blue: 30 } });
    App.Production.refreshColorStock();

    ['Red', 'Blue'].forEach(color => {
      const line = stockLine(cellOf(row, color));
      expect(line.textContent).toBe('Stock 80');
      expect(isRed(line)).toBe(false);
      expect(line.title).toContain('Chain Cover Bolt: 80 Pcs in stock.');
      expect(line.title).toContain('This lot uses 50 of it in all.');
    });
  });

  test('the size decides which Stock row it reads', () => {
    const row = plainRow(['Red'], { itemName: 'Chain Cover Bolt', size: '20 inch', qty: { Red: 2 } });
    App.Production.refreshColorStock();
    expect(stockLine(cellOf(row, 'Red')).textContent).toBe('Stock 5');
  });

  test('it turns red when the colours together need more than there is', () => {
    const row = plainRow(['Red', 'Blue'], { itemName: 'Chain Cover Bolt', qty: { Red: 50, Blue: 40 } });
    App.Production.refreshColorStock();

    ['Red', 'Blue'].forEach(color => {
      const line = stockLine(cellOf(row, color));
      expect(isRed(line)).toBe(true);
      expect(line.title).toContain('Short by 10.');
    });
  });

  test('the same item in the Common table counts toward the need too', () => {
    const row = plainRow(['Red'], { itemName: 'Chain Cover Bolt', qty: { Red: 50 } });
    App.Production.addComponentRow({ itemName: 'Chain Cover Bolt', size: '', sourceType: 'ITEM', qty: 40 });
    App.Production.refreshColorStock();

    const line = stockLine(cellOf(row, 'Red'));
    expect(line.title).toContain('This lot uses 90 of it in all.');
    expect(isRed(line)).toBe(true);
  });

  test('a cell measured in another unit is compared in the stock unit', () => {
    const row = plainRow(['Red'], { itemName: 'Spoke', size: '20 inch', qty: { Red: 2 } });
    row.dataset.unit = 'Dozen';
    App.Production.refreshColorStock();

    // 2 Dozen = 24 Pcs against 20 Pcs in stock.
    const line = stockLine(cellOf(row, 'Red'));
    expect(line.textContent).toBe('Stock 20');
    expect(line.title).toContain('Short by 4.');
  });

  test('a Pool row is compared in pieces, whatever Base Unit its name has', () => {
    App.Utils.findItemRecord = () => ({ name: 'Mudguard 20', baseUnit: 'Dozen' });
    const row = plainRow(['Blue'], { itemName: 'Mudguard 20', sourceType: 'POOL', qty: { Blue: 36 } });
    row.dataset.unit = 'Pcs';
    App.Production.refreshColorStock();

    const line = stockLine(cellOf(row, 'Blue'));
    expect(line.textContent).toBe('Pool 30');
    expect(line.title).toContain('Short by 6.');
  });

  test('a merged row shows each colour its own sticker', () => {
    const row = mergedRow(['RED-BLUE', 'PINK-PURPLE'], 'SCOOBY-STICKER-Backrest', 'GENERAL', {
      'RED-BLUE': { itemName: 'SCOOBY-STICKER-Backrest Red-Blue', qty: 40 },
      'PINK-PURPLE': { itemName: 'SCOOBY-STICKER-Backrest Pink-Purple', qty: 40 },
    });
    App.Production.refreshColorStock();

    const redBlue = stockLine(cellOf(row, 'RED-BLUE'));
    const pinkPurple = stockLine(cellOf(row, 'PINK-PURPLE'));
    expect(redBlue.textContent).toBe('Stock 240');
    expect(isRed(redBlue)).toBe(false);
    expect(pinkPurple.textContent).toBe('Stock 30');
    expect(isRed(pinkPurple)).toBe(true);
    expect(pinkPurple.title).toContain('Short by 10.');
  });

  test('a cell shows its stock before a quantity is typed, and nothing before an item is picked', () => {
    const row = mergedRow(['RED-BLUE', 'PINK-PURPLE'], 'SCOOBY-STICKER-Backrest', 'GENERAL', {
      'RED-BLUE': { itemName: 'SCOOBY-STICKER-Backrest Red-Blue', qty: undefined },
    });
    App.Production.refreshColorStock();

    expect(stockLine(cellOf(row, 'RED-BLUE')).textContent).toBe('Stock 240');
    expect(stockLine(cellOf(row, 'PINK-PURPLE'))).toBeNull();
  });

  test('an item with no Stock row says so instead of showing a zero', () => {
    const row = plainRow(['Red'], { itemName: 'Never Stocked Part', qty: { Red: 5 } });
    App.Production.refreshColorStock();

    const line = stockLine(cellOf(row, 'Red'));
    expect(line.textContent).toBe('Stock –');
    expect(isRed(line)).toBe(false);
    expect(line.title).toContain('no row on the Stock page');
  });

  test('a Pool row reads each colour from its own bucket, untagged only', () => {
    const row = plainRow(['Blue', 'Red', 'Black'], {
      itemName: 'Mudguard 20', sourceType: 'POOL', qty: { Blue: 10, Red: 10 },
    });
    App.Production.refreshColorStock();

    const blue = stockLine(cellOf(row, 'Blue'));
    const red = stockLine(cellOf(row, 'Red'));
    const black = stockLine(cellOf(row, 'Black'));
    expect(blue.textContent).toBe('Pool 30');
    expect(isRed(blue)).toBe(false);
    expect(blue.title).toContain('Warehouse Pool, Mudguard 20 — Blue: 30 available.');
    expect(red.textContent).toBe('Pool 0');
    expect(isRed(red)).toBe(true);
    // Below zero is flagged even with nothing typed in that colour.
    expect(black.textContent).toBe('Pool -4');
    expect(isRed(black)).toBe(true);
  });

  test('a picked bucket is read instead of the column colour', () => {
    const row = plainRow(['Red'], { itemName: 'Mudguard 20', sourceType: 'POOL', poolColor: 'Blue', qty: { Red: 10 } });
    App.Production.refreshColorStock();

    const line = stockLine(cellOf(row, 'Red'));
    expect(line.textContent).toBe('Pool 30');
    expect(isRed(line)).toBe(false);
  });

  test('a removed row stops counting toward the need', () => {
    const row = plainRow(['Red'], { itemName: 'Chain Cover Bolt', qty: { Red: 50 } });
    const extra = App.Production.addMatrixItemRow({ itemName: 'Chain Cover Bolt', size: '', narration: '', sourceType: 'ITEM' });
    cellOf(extra, 'Red').querySelector('.matrix-qty').value = '40';
    App.Production.refreshColorStock();
    expect(isRed(stockLine(cellOf(row, 'Red')))).toBe(true);

    App.Production.removeMatrixRow(extra.id);
    expect(isRed(stockLine(cellOf(row, 'Red')))).toBe(false);
  });

  test('nothing is drawn before the stock has loaded', () => {
    App.Production._colorStockData = null;
    const row = plainRow(['Red'], { itemName: 'Chain Cover Bolt', qty: { Red: 50 } });
    App.Production.refreshColorStock();
    expect(stockLine(cellOf(row, 'Red'))).toBeNull();
  });

  test('a list that failed to load leaves its cells blank, not zero', () => {
    App.Production._colorStockData = { stock: STOCK, poolAvail: null };
    const row = plainRow(['Blue'], { itemName: 'Mudguard 20', sourceType: 'POOL', qty: { Blue: 10 } });
    App.Production.refreshColorStock();
    expect(stockLine(cellOf(row, 'Blue'))).toBeNull();
  });
});

// What Pending and In Progress lots will add to the pool, as
// getUnfinishedPoolColors sends it.
describe('colours of lots still being made', () => {
  const COMING = [
    { outputItemName: 'Mudguard 20', processId: 'PRC-9', color: 'Red', qty: 25,
      lots: [{ lotNumber: 'LOT-MG-0007', status: 'Pending', assignedTo: 'Rakesh', qty: 25 }] },
    { outputItemName: 'Mudguard 20', processId: 'PRC-9', color: 'Wine', qty: 12,
      lots: [{ lotNumber: 'LOT-MG-0008', status: 'In Progress', assignedTo: '', qty: 12 }] },
  ];
  const isAmber = el => el.classList.contains('is-coming');
  const poolRow = (color, qty) =>
    plainRow([color], { itemName: 'Mudguard 20', sourceType: 'POOL', qty: { [color]: qty } });

  beforeEach(() => {
    mount();
    App.Production._colorStockData = {
      stock: STOCK,
      poolAvail: App.Production._poolAvailByItemColor(App.Production._withComingColors(POOL_ROWS, COMING)),
    };
  });

  test('a need the unfinished lots cover is amber, and names the lot', () => {
    const row = poolRow('Red', 20);
    App.Production.refreshColorStock();
    const line = stockLine(cellOf(row, 'Red'));
    expect(line.textContent).toBe('Pool 0 +25');
    expect(line.title).toContain('Pending: LOT-MG-0007 (25, Rakesh).');
    expect(isAmber(line)).toBe(true);
    expect(isRed(line)).toBe(false);
  });

  test('a need beyond them is red', () => {
    const row = poolRow('Red', 30);
    App.Production.refreshColorStock();
    const line = stockLine(cellOf(row, 'Red'));
    expect(isRed(line)).toBe(true);
    expect(isAmber(line)).toBe(false);
  });

  test('a colour the pool never held is there with what is coming', () => {
    const row = poolRow('Wine', 12);
    App.Production.refreshColorStock();
    const line = stockLine(cellOf(row, 'Wine'));
    expect(line.textContent).toBe('Pool 0 +12');
    expect(line.title).toContain('In Progress: LOT-MG-0008 (12).');
    expect(isAmber(line)).toBe(true);
  });

  test('a colour with enough in the pool says nothing of colour', () => {
    const row = poolRow('Blue', 10);
    App.Production.refreshColorStock();
    const line = stockLine(cellOf(row, 'Blue'));
    expect(line.textContent).toBe('Pool 30');
    expect(isAmber(line) || isRed(line)).toBe(false);
  });

  test('the pool rows themselves are left as they came', () => {
    const before = JSON.stringify(POOL_ROWS);
    const rows = App.Production._withComingColors(POOL_ROWS, COMING);
    expect(JSON.stringify(POOL_ROWS)).toBe(before);
    expect(rows).toHaveLength(POOL_ROWS.length + 1);
    // The product's own Blue is not the one a lot can draw on.
    expect(rows.filter(r => r.productTag).every(r => r.coming === undefined)).toBe(true);
  });

  test.each([
    ['refused', () => ({ success: false, message: 'Not authorized' })],
    ['lost', () => { throw new Error('network'); }],
  ])('the form still gets the pool when that list is %s', async (_how, answer) => {
    App.Production._procDataCache = {};
    global.Api = {
      call: jest.fn(async method => (method === 'getWarehousePoolData'
        ? { success: true, data: POOL_ROWS } : answer())),
    };
    const res = await App.Production._fetchWarehousePoolData();
    expect(res.success).toBe(true);
    expect(res.data).toEqual(POOL_ROWS);
  });
});

describe('Editing a lot', () => {
  beforeEach(() => {
    mount();
    loadStock();
  });

  function editing(lot) {
    App.State.globalProduction = [{ rowIdx: 77, ...lot }];
    document.getElementById('productionRowIdx').value = '77';
  }

  test('a Completed lot is short only by what it needs beyond what it already used', () => {
    // 80 left after this lot took its 100.
    editing({
      status: 'Completed',
      componentsConsumed: [{ itemName: 'Chain Cover Bolt', size: '', sourceType: 'ITEM', qty: 100, colorGroup: 'Red' }],
    });
    const row = plainRow(['Red'], { itemName: 'Chain Cover Bolt', qty: { Red: 100 } });
    App.Production.refreshColorStock();

    const line = stockLine(cellOf(row, 'Red'));
    expect(line.textContent).toBe('Stock 80');
    expect(isRed(line)).toBe(false);
    expect(line.title).toContain('the 100 it had used is already out of this figure');

    cellOf(row, 'Red').querySelector('.matrix-qty').value = '190';
    App.Production.refreshColorStock();
    expect(isRed(line)).toBe(true);
    expect(line.title).toContain('Short by 10.');
  });

  test('the saved status counts, not the Status box', () => {
    editing({ status: 'In Progress', componentsConsumed: [{ itemName: 'Chain Cover Bolt', sourceType: 'ITEM', qty: 100 }] });
    document.getElementById('productionStatus').value = 'Completed';
    const row = plainRow(['Red'], { itemName: 'Chain Cover Bolt', qty: { Red: 100 } });
    App.Production.refreshColorStock();

    // Still open, so nothing is out of Stock yet: 100 against 80 is short.
    expect(isRed(stockLine(cellOf(row, 'Red')))).toBe(true);
  });

  test('a lot received in part is flagged only below zero', () => {
    editing({ status: 'In Progress', receivedQty: 20, componentsConsumed: [] });
    const row = plainRow(['Blue', 'Black'], { itemName: 'Mudguard 20', sourceType: 'POOL', qty: { Blue: 500, Black: 1 } });
    App.Production.refreshColorStock();

    const blue = stockLine(cellOf(row, 'Blue'));
    expect(isRed(blue)).toBe(false);
    expect(blue.title).toContain('Part of this lot is received');
    expect(isRed(stockLine(cellOf(row, 'Black')))).toBe(true);
  });
});

describe('Per-Process Pool tables', () => {
  beforeEach(() => {
    mount();
    loadStock();
  });

  test('each colour cell shows its own bucket', () => {
    document.getElementById('productionPoolColorGroupsContainer').innerHTML = `
      <table class="prod-color-table"><tbody><tr>
        <td><select class="prod-comp-item-select"><option value="pool:Mudguard 20" selected data-name="Mudguard 20">Mudguard 20</option></select></td>
        <td><input class="prod-comp-size" value=""></td>
        <td><input class="matrix-qty pool-group-qty" data-color="Blue" value="40"></td>
        <td><input class="matrix-qty pool-group-qty" data-color="Red" value=""></td>
      </tr></tbody></table>`;
    App.Production.refreshColorStock();

    const [blue, red] = Array.from(document.querySelectorAll('#productionPoolColorGroupsContainer .matrix-stock'));
    expect(blue.textContent).toBe('Pool 30');
    expect(isRed(blue)).toBe(true);
    expect(blue.title).toContain('Short by 10.');
    expect(red.textContent).toBe('Pool 0');
    expect(isRed(red)).toBe(false);
  });
});

describe('Loading and live updates', () => {
  beforeEach(() => mount());

  test('loads with the other hints, then follows what is typed', async () => {
    global.Api = {
      call: async name => {
        if (name === 'getStockData') return { success: true, data: STOCK };
        if (name === 'getWarehousePoolData') return { success: true, data: POOL_ROWS };
        return { success: true, data: [] };
      },
    };
    const row = plainRow(['Red'], { itemName: 'Chain Cover Bolt', qty: { Red: 50 } });
    await App.Production.refreshPoolAvailability();

    const line = stockLine(cellOf(row, 'Red'));
    expect(line.textContent).toBe('Stock 80');
    expect(isRed(line)).toBe(false);

    const input = cellOf(row, 'Red').querySelector('.matrix-qty');
    input.value = '81';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    expect(isRed(line)).toBe(true);

    // Typing elsewhere in the form does not redraw it.
    input.value = '10';
    document.getElementById('productionRemarks').dispatchEvent(new Event('input', { bubbles: true }));
    expect(isRed(line)).toBe(true);
    delete global.Api;
  });

  test('a failed pool fetch still leaves the Stock figures', async () => {
    global.Api = {
      call: async name => {
        if (name === 'getStockData') return { success: true, data: STOCK };
        if (name === 'getWarehousePoolData') throw new Error('offline');
        return { success: true, data: [] };
      },
    };
    const row = plainRow(['Red'], { itemName: 'Chain Cover Bolt', qty: { Red: 50 } });
    await App.Production.refreshPoolAvailability();
    expect(stockLine(cellOf(row, 'Red')).textContent).toBe('Stock 80');
    delete global.Api;
  });
});
