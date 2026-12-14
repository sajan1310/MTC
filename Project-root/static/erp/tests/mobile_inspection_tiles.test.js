/**
 * The inspection checklist as tiles (MApp.Inspection._groupHtml; the
 * owner, 2026-12-14: the list was hard to read on the tablet; tiles of
 * medium size, grouped by item, "with name and color as subtitle and stock
 * as caption"; and a choice between tiles and the list).
 *
 * The server says which item each row's tile goes under (getInspection's
 * `row`, inspection_service.attach_rows, the Materials List's rule; tested
 * in tests/erp/test_inspection.py). What this file holds is the screen's
 * side: one tile per row under its item's heading, rows every colour shares
 * together at the end, a tile being its row's box, its photo and remark
 * buttons working as on the list, and the Tiles | List switch.
 */

'use strict';

const fs = require('fs');
const path = require('path');

const VIEWS_HTML = fs.readFileSync(
  path.join(__dirname, '..', '..', '..', 'templates', 'erp', 'partials', 'mobile_views.html'), 'utf8'
);
const STYLES = fs.readFileSync(path.join(__dirname, '..', 'mobile_styles.css'), 'utf8');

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

// A tablet unless told otherwise; `listeners` collects what the screen
// asks to hear about, so a test can turn it.
let tablet = true;
let listeners = [];

// `keepStorage`: the app opened again on the same device.
function mount(opts = {}) {
  jest.resetModules();
  global.fetch = jest.fn();
  tablet = true;
  listeners = [];
  if (!opts.keepStorage) localStorage.clear();
  window.matchMedia = jest.fn(query => ({
    get matches() {
      return query === '(min-width: 46rem)' || query === MApp.Inspection.TILES ? tablet : false;
    },
    addEventListener: (type, fn) => listeners.push(fn)
  }));
  document.body.innerHTML = `
    <div id="mapp-sheet-backdrop"></div>
    ${sheet('sheet-inspections')}
    ${sheet('sheet-inspection')}
    <div class="mb-toast-stack" id="mapp-toast-stack"></div>`;
  loadAsGlobal('api.js', 'Api');
  global.PO_STATUS = Object.freeze({ ISSUED: 'PO Issued', PARTIAL: 'Partially Received', COMPLETED: 'Completed', CANCELLED: 'Cancelled' });
  loadAsGlobal('mobile.js', 'MApp');
  MApp.Sheet._stack = [];
}

afterEach(() => {
  delete window.matchMedia;
});

const LOT = {
  rowIdx: 7, lotNumber: 'LOT-PNT005-0011', date: '14/12/2026', dateRaw: '2026-12-14',
  processName: 'Fitting', outputItemName: 'Kids Cycle', productName: '',
  qty: 20, status: 'Pending', colors: ['Blue', 'Red'], updatedAt: ''
};

function row(key, itemName, qty, extra = {}) {
  return {
    key, itemName, size: '', color: '', narration: '', qty, unit: 'Pcs',
    fingerprint: `${qty}|`, state: 'pending', result: null, previous: null,
    row: itemName, photoUrl: '', photoSource: 'stock', photoColor: '', canSetPhoto: true,
    stock: null, remark: null, ...extra
  };
}

const stock = (qty, extra = {}) => ({ qty, unit: 'Pcs', source: 'stock', color: '', short: false, ...extra });

// A spoke every colour shares (first on the sheet, last on screen), a seat
// in two variants (one item: "Seat"), and a frame from the pool in two
// buckets, the red one with no photo yet.
function items() {
  return [
    row('spoke', 'Spoke 13G', 1440, { size: '20 inch', narration: 'Zinc', stock: stock(2000), state: 'checked', result: 'pass' }),
    row('seat white|blue', 'Seat White', 10, {
      color: 'Blue', row: 'Seat', photoUrl: '/erp/item-photo/4?v=1', stock: stock(35)
    }),
    row('seat black|red', 'Seat Black', 10, {
      color: 'Red', row: 'Seat', photoUrl: '/erp/item-photo/5?v=1', stock: stock(3, { short: true })
    }),
    row('frame|blue', 'Painted Frame', 10, {
      size: '20 inch', color: 'Blue', photoSource: 'pool', photoColor: 'Blue',
      photoUrl: '/erp/pool-photo/8?v=2', stock: stock(12, { source: 'pool', color: 'Blue' })
    }),
    row('frame|red', 'Painted Frame', 10, {
      size: '20 inch', color: 'Red', photoSource: 'pool', photoColor: 'Red',
      stock: stock(0, { source: 'pool', color: 'Red', short: true })
    })
  ];
}

function checklist(overrides = {}) {
  return {
    success: true,
    data: {
      lot: { ...LOT },
      inspection: { status: 'in_progress', remarks: '', stage: 'partial' },
      items: items(),
      removed: [],
      summary: { total: 5, checked: 1, revised: 0, added: 0, removed: 0, complete: false },
      inspector: { id: 3, name: 'Alex Doe', role: 'quality_lead', roleLabel: 'Quality Lead' },
      canAcknowledge: false,
      canReturn: false,
      ...overrides
    }
  };
}

const flush = () => new Promise(resolve => setTimeout(resolve, 0));
const body = () => document.getElementById('inspection-body');
const groups = () => [...body().querySelectorAll('.mb-insp-group')];
const group = name => groups().find(g => g.querySelector('.mb-insp-group-name').textContent === name);
const tilesOf = g => [...g.querySelectorAll('.mb-insp-tile')];
const tile = key => [...body().querySelectorAll('.mb-insp-tile')].find(t => t.dataset.inspRow === key);
const text = el => el.textContent.replace(/\s+/g, ' ').trim();
const viewBtn = view => body().querySelector(`[data-insp-view="${view}"]`);

async function openChecklist(response = checklist()) {
  MApp.Api.call = jest.fn(async () => response);
  MApp.Api.mutate = jest.fn();
  await MApp.Inspection.openChecklist(7);
}

beforeEach(mount);

describe('tiles, grouped by item', () => {
  test('one tile per row under its item\'s name; rows every colour shares together at the end', async () => {
    await openChecklist();
    expect(body().querySelector('.mb-insp-list').classList.contains('mb-insp-tiles')).toBe(true);
    expect(body().querySelector('.mb-insp-row')).toBeNull();
    expect(groups().map(g => g.querySelector('.mb-insp-group-name').textContent))
      .toEqual(['Seat', 'Painted Frame', 'All colours']);
    expect(text(group('Painted Frame').querySelector('.mb-insp-group-meta'))).toBe('20 inch');

    const seat = tilesOf(group('Seat'));
    expect(seat.map(t => t.dataset.inspRow)).toEqual(['seat white|blue', 'seat black|red']);
    // Name, colour as subtitle, quantity, stock as caption.
    expect(seat.map(t => text(t.querySelector('.mb-insp-tile-name')))).toEqual(['Seat White', 'Seat Black']);
    expect(seat.map(t => text(t.querySelector('.mb-insp-tile-sub')))).toEqual(['Blue', 'Red']);
    expect(text(seat[0].querySelector('.mb-insp-qty'))).toBe('10 Pcs');
    expect(text(seat[0].querySelector('.mb-insp-stock'))).toBe('Stock 35 Pcs');
    expect(text(group('Seat').querySelector('.mb-insp-group-count'))).toBe('0/2 ticked');

    // A row every colour shares: its size and specification as subtitle,
    // which "All colours" does not say.
    const spoke = tile('spoke');
    expect(text(spoke.querySelector('.mb-insp-tile-sub'))).toBe('20 inch · Zinc');
    expect(spoke.querySelector('.mb-insp-check').checked).toBe(true);
    expect(spoke.classList.contains('is-ticked')).toBe(true);
    expect(text(group('All colours').querySelector('.mb-insp-group-count'))).toBe('1/1 ticked');
  });

  test('on a lot with no colours, the shared rows are headed "Items"', async () => {
    const res = checklist();
    res.data.lot.colors = [];
    res.data.items = [row('spoke', 'Spoke 13G', 1440)];
    await openChecklist(res);
    expect(groups().map(g => g.querySelector('.mb-insp-group-name').textContent)).toEqual(['Items']);
  });

  test('a tile is its row\'s box: a tap on it ticks that row, and the tile and its group follow', async () => {
    await openChecklist();
    const t = tile('seat white|blue');
    const box = t.querySelector('.mb-insp-check');
    // The tile names its own box: its first button is the photo.
    expect(t.htmlFor).toBe(box.id);
    expect(new Set([...body().querySelectorAll('.mb-insp-tile .mb-insp-check')].map(b => b.id)).size).toBe(5);

    MApp.Api.mutate = jest.fn(async () => ({
      success: true,
      data: {
        item: { ...items()[1], state: 'checked', result: 'pass' },
        summary: { total: 5, checked: 2, complete: false },
        stage: 'partial'
      }
    }));
    t.querySelector('.mb-insp-tile-name').click();
    await flush();

    expect(MApp.Api.mutate).toHaveBeenCalledWith('setInspectionCheck', 7, 'seat white|blue', 'checked', '10|');
    const fresh = tile('seat white|blue');
    expect(fresh.classList.contains('is-ticked')).toBe(true);
    expect(fresh.htmlFor).toBe(fresh.querySelector('.mb-insp-check').id);
    expect(text(group('Seat').querySelector('.mb-insp-group-count'))).toBe('1/2 ticked');
    expect(document.getElementById('inspection-progress').textContent).toContain('2/5');
  });

  test('a tap on the photo opens it, with Change photo, and ticks nothing; a tile with none offers the camera', async () => {
    await openChecklist();
    MApp.PhotoViewer.open = jest.fn();
    const photo = tile('seat white|blue').querySelector('[data-insp-photo]');
    expect(photo.classList.contains('mb-insp-photo-tile')).toBe(true);
    expect(photo.querySelector('img').getAttribute('src')).toBe('/erp/item-photo/4?v=1&size=thumb');
    photo.click();
    expect(MApp.PhotoViewer.open).toHaveBeenCalledWith('/erp/item-photo/4?v=1', 'Seat White', expect.objectContaining({ onChange: expect.any(Function) }));
    expect(MApp.Api.mutate).not.toHaveBeenCalled();

    const add = tile('frame|red').querySelector('.mb-insp-photo-add');
    expect(add.textContent).toContain('Add photo');
    MApp.Inspection.choosePhoto = jest.fn();
    add.click();
    expect(MApp.Inspection.choosePhoto).toHaveBeenCalledWith('frame|red');
    expect(MApp.Api.mutate).not.toHaveBeenCalled();
  });

  test('a photo saved shows on its tiles at once', async () => {
    await openChecklist();
    MApp.Inspection._settlePhoto = jest.fn();
    MApp.Inspection._photoSaved(7, {
      itemName: 'Painted Frame', size: '20 inch', photoSource: 'pool', photoColor: 'Red', photoUrl: '/erp/pool-photo/9?v=1'
    }, 'data:image/jpeg;base64,AAA', 'Photo saved.');
    expect(tile('frame|red').querySelector('img').getAttribute('src')).toBe('data:image/jpeg;base64,AAA');
    expect(tile('frame|blue').querySelector('img').getAttribute('src')).toBe('/erp/pool-photo/8?v=2&size=thumb');
  });

  test('the stock caption is red when the lot needs more than the records hold', async () => {
    await openChecklist();
    const red = tile('frame|red').querySelector('.mb-insp-stock');
    expect(text(red)).toContain('Pool · Red 0 Pcs');
    expect(red.classList.contains('is-short')).toBe(true);
    expect(tile('frame|blue').querySelector('.mb-insp-stock').classList.contains('is-short')).toBe(false);
  });

  test('every tile has its remark button, and its remark under it', async () => {
    const res = checklist();
    res.data.items[2].remark = { text: 'Torn cover', byName: 'Alex Doe', at: '' };
    await openChecklist(res);
    expect(text(tile('seat black|red').querySelector('.mb-insp-remark'))).toContain('Torn cover');
    MApp.Inspection.editRemark = jest.fn();
    tile('seat white|blue').querySelector('[data-insp-remark]').click();
    expect(MApp.Inspection.editRemark).toHaveBeenCalledWith('seat white|blue');
    expect(MApp.Api.mutate).not.toHaveBeenCalled();
  });

  test('a cleared lot shows its tiles with every box held', async () => {
    await openChecklist(checklist({ inspection: { status: 'cleared', stage: 'cleared', clearedByName: 'Alex', clearedByRole: 'Admin' } }));
    const boxes = [...body().querySelectorAll('.mb-insp-tile .mb-insp-check')];
    expect(boxes.length).toBe(5);
    expect(boxes.every(b => b.disabled)).toBe(true);
  });
});

describe('Tiles or List', () => {
  test('a tablet opens on tiles, a phone on the list, each with the switch saying so', async () => {
    await openChecklist();
    expect(viewBtn('tiles').getAttribute('aria-selected')).toBe('true');
    expect(viewBtn('list').getAttribute('aria-selected')).toBe('false');

    tablet = false;
    await openChecklist();
    expect(body().querySelector('.mb-insp-tile')).toBeNull();
    expect(body().querySelectorAll('.mb-insp-row')).toHaveLength(5);
    expect(viewBtn('list').getAttribute('aria-selected')).toBe('true');
  });

  test('the switch changes the view at once, keeps what was being typed, and the device remembers it', async () => {
    await openChecklist();
    document.getElementById('inspection-remarks').value = 'Two seats torn';
    viewBtn('list').click();
    expect(body().querySelector('.mb-insp-tile')).toBeNull();
    expect(body().querySelectorAll('.mb-insp-row')).toHaveLength(5);
    expect(viewBtn('list').getAttribute('aria-selected')).toBe('true');
    expect(document.getElementById('inspection-remarks').value).toBe('Two seats torn');
    expect(localStorage.getItem('mapp.inspectionView')).toBe('list');

    // The next lot, and the app opened again, keep the list.
    await openChecklist();
    expect(body().querySelector('.mb-insp-tile')).toBeNull();
    mount({ keepStorage: true });
    await openChecklist();
    expect(body().querySelector('.mb-insp-tile')).toBeNull();
  });

  test('a phone can have tiles too', async () => {
    tablet = false;
    await openChecklist();
    viewBtn('tiles').click();
    expect(body().querySelectorAll('.mb-insp-tile')).toHaveLength(5);
    expect(localStorage.getItem('mapp.inspectionView')).toBe('tiles');
  });

  test('no choice made: crossing into a tablet\'s width redraws the open checklist as tiles; a choice made holds', async () => {
    tablet = false;
    MApp.Api.call = jest.fn(async name => (name === 'getInspectionLots' ? { success: true, data: [] } : checklist()));
    MApp.Api.mutate = jest.fn();
    await MApp.Inspection.open();
    await MApp.Inspection.openChecklist(7);
    document.getElementById('inspection-remarks').value = 'Two seats torn';

    tablet = true;
    listeners.forEach(fn => fn());
    expect(body().querySelectorAll('.mb-insp-tile')).toHaveLength(5);
    expect(document.getElementById('inspection-remarks').value).toBe('Two seats torn');

    viewBtn('list').click();
    tablet = false;
    listeners.forEach(fn => fn());
    tablet = true;
    listeners.forEach(fn => fn());
    expect(body().querySelector('.mb-insp-tile')).toBeNull();
  });

  test('tiles are of medium size and keep the photo\'s shape', () => {
    const rule = sel => {
      const at = STYLES.indexOf(`${sel} {`);
      return STYLES.slice(at, STYLES.indexOf('}', at));
    };
    // Four colours side by side on an 800px tablet.
    expect(rule('.mb-insp-group-tiles')).toContain('minmax(min(100%, 10.5rem), 1fr)');
    // A 4:3 frame, no taller than 9rem, the photo whole inside it.
    expect(rule('.mb-insp-photo.mb-insp-photo-tile')).toContain('aspect-ratio: 4 / 3');
    expect(rule('.mb-insp-photo.mb-insp-photo-tile')).toContain('max-height: 9rem');
    expect(rule('.mb-insp-photo-tile img')).toContain('object-fit: contain');
  });
});
