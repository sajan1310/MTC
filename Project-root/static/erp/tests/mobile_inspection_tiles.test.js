/**
 * The inspection checklist as tiles on a tablet (MApp.Inspection._tileHtml;
 * the owner, 2026-12-14: the list was hard to read on the tablet, and tiles
 * of medium size -- not a whole screen, not too small to read).
 *
 * The server says which rows share a tile (getInspection's `row` and
 * `tag`, inspection_service.attach_rows, the Materials List's rule; tested
 * in tests/erp/test_inspection.py). What this file holds is the screen's
 * side: one tile per item, a tick line per colour, one tile and one tick
 * for a row every colour shares, the photo once when the lines share it and
 * one per photo when they do not, stock once when it is the same, a tick
 * still one row, and a phone keeping its list.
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

function mount() {
  jest.resetModules();
  global.fetch = jest.fn();
  tablet = true;
  listeners = [];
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
    row: itemName, tag: '', photoUrl: '', photoSource: 'stock', photoColor: '', canSetPhoto: true,
    stock: null, remark: null, ...extra
  };
}

const stock = (qty, extra = {}) => ({ qty, unit: 'Pcs', source: 'stock', color: '', short: false, ...extra });

// A seat in two variants (folded into one "Seat" tile, tagged), a frame
// from the pool in two buckets (one tile, a photo per bucket), and a spoke
// every colour shares (its own tile, one tick).
function items() {
  return [
    row('seat white|blue', 'Seat White', 10, {
      color: 'Blue', row: 'Seat', tag: 'White', photoUrl: '/erp/item-photo/4?v=1', stock: stock(35)
    }),
    row('seat black|red', 'Seat Black', 10, {
      color: 'Red', row: 'Seat', tag: 'Black', photoUrl: '/erp/item-photo/5?v=1', stock: stock(3, { short: true })
    }),
    row('frame|blue', 'Painted Frame', 10, {
      size: '20 inch', color: 'Blue', tag: 'Blue', photoSource: 'pool', photoColor: 'Blue',
      photoUrl: '/erp/pool-photo/8?v=2', stock: stock(12, { source: 'pool', color: 'Blue' })
    }),
    row('frame|red', 'Painted Frame', 10, {
      size: '20 inch', color: 'Red', tag: 'Red', photoSource: 'pool', photoColor: 'Red',
      stock: stock(0, { source: 'pool', color: 'Red', short: true })
    }),
    row('spoke', 'Spoke 13G', 1440, { size: '20 inch', narration: 'Zinc', stock: stock(2000), state: 'checked', result: 'pass' })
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
const tiles = () => [...body().querySelectorAll('.mb-insp-tile')];
const tileNamed = name => tiles().find(t => t.querySelector('.mb-insp-tile-name').textContent === name);
const lines = tile => [...tile.querySelectorAll('.mb-insp-line')];
const text = el => el.textContent.replace(/\s+/g, ' ').trim();

async function openChecklist(response = checklist()) {
  MApp.Api.call = jest.fn(async () => response);
  MApp.Api.mutate = jest.fn();
  await MApp.Inspection.openChecklist(7);
}

beforeEach(mount);

describe('on a tablet', () => {
  test('one tile per item, its colours each a line, and a row every colour shares a tile of its own', async () => {
    await openChecklist();
    expect(body().querySelector('.mb-insp-list').classList.contains('mb-insp-tiles')).toBe(true);
    expect(body().querySelector('.mb-insp-row')).toBeNull();
    expect(tiles().map(t => t.querySelector('.mb-insp-tile-name').textContent))
      .toEqual(['Seat', 'Painted Frame', 'Spoke 13G']);

    const seat = tileNamed('Seat');
    expect(lines(seat).map(l => l.dataset.inspRow)).toEqual(['seat white|blue', 'seat black|red']);
    expect(text(lines(seat)[0].querySelector('.mb-insp-line-head'))).toBe('Blue White');
    expect(text(lines(seat)[0].querySelector('.mb-insp-qty'))).toBe('10 Pcs');
    expect(seat.querySelector('.mb-insp-tile-count').textContent).toBe('0/2 ticked');

    const spoke = tileNamed('Spoke 13G');
    expect(text(spoke.querySelector('.mb-insp-tile-meta'))).toBe('20 inch · Zinc');
    expect(lines(spoke)).toHaveLength(1);
    expect(text(lines(spoke)[0].querySelector('.mb-insp-line-head'))).toBe('All colours');
    expect(lines(spoke)[0].querySelector('.mb-insp-check').checked).toBe(true);
    expect(spoke.classList.contains('is-ticked')).toBe(true);
    // One line: no count to show.
    expect(spoke.querySelector('.mb-insp-tile-count')).toBeNull();
  });

  test('a row every colour shares on a lot with no colours reads "Quantity"', async () => {
    const res = checklist();
    res.data.lot.colors = [];
    res.data.items = [row('spoke', 'Spoke 13G', 1440)];
    await openChecklist(res);
    expect(text(body().querySelector('.mb-insp-line-head'))).toBe('Quantity');
  });

  test('ticking a line sends that row alone and redraws its tile with the new count', async () => {
    await openChecklist();
    MApp.Api.mutate = jest.fn(async () => ({
      success: true,
      data: {
        item: { ...items()[0], state: 'checked', result: 'pass' },
        summary: { total: 5, checked: 2, complete: false },
        stage: 'partial',
        lotStatus: 'In Progress'
      }
    }));
    const box = lines(tileNamed('Seat'))[0].querySelector('.mb-insp-check');
    box.checked = true;
    box.dispatchEvent(new Event('change'));
    await flush();

    expect(MApp.Api.mutate).toHaveBeenCalledWith('setInspectionCheck', 7, 'seat white|blue', 'checked', '10|');
    const seat = tileNamed('Seat');
    expect(seat.querySelector('.mb-insp-tile-count').textContent).toBe('1/2 ticked');
    expect(lines(seat)[0].classList.contains('is-ticked')).toBe(true);
    expect(lines(seat)[1].querySelector('.mb-insp-check').checked).toBe(false);
    expect(seat.classList.contains('is-ticked')).toBe(false);
    expect(document.getElementById('inspection-progress').textContent).toContain('2/5');
  });

  test('lines that share a photo show it once across the tile; a tap opens it with Change photo', async () => {
    await openChecklist();
    MApp.PhotoViewer.open = jest.fn();
    const spoke = tileNamed('Spoke 13G');
    const photos = spoke.querySelectorAll('.mb-insp-tile-photo [data-insp-photo]');
    expect(photos).toHaveLength(1);
    // Not inside a line, so a tap on it never ticks anything.
    expect(photos[0].closest('[data-insp-row]')).toBeNull();
    expect(spoke.querySelector('.mb-insp-tile-shot')).toBeNull();

    const seatPhoto = tileNamed('Seat').querySelector('[data-insp-photo-key="seat white|blue"]');
    seatPhoto.click();
    expect(MApp.PhotoViewer.open).toHaveBeenCalledWith('/erp/item-photo/4?v=1', 'Seat White', expect.objectContaining({ onChange: expect.any(Function) }));
    expect(MApp.Api.mutate).not.toHaveBeenCalled();
  });

  test('lines with different photos show one each, captioned with their colours; one not taken yet offers the camera', async () => {
    await openChecklist();
    const frame = tileNamed('Painted Frame');
    const shots = [...frame.querySelectorAll('.mb-insp-tile-shot')];
    expect(shots.map(s => s.querySelector('figcaption').textContent)).toEqual(['Blue', 'Red']);
    expect(shots[0].querySelector('img').getAttribute('src')).toBe('/erp/pool-photo/8?v=2&size=thumb');
    const add = shots[1].querySelector('.mb-insp-photo-add');
    expect(add.dataset.inspPhotoKey).toBe('frame|red');
    expect(add.textContent).toContain('Add photo');

    const seatShots = [...tileNamed('Seat').querySelectorAll('.mb-insp-tile-shot figcaption')];
    expect(seatShots.map(c => c.textContent)).toEqual(['White', 'Black']);

    MApp.Inspection.choosePhoto = jest.fn();
    add.click();
    expect(MApp.Inspection.choosePhoto).toHaveBeenCalledWith('frame|red');
  });

  test('a photo saved shows on its tile at once', async () => {
    await openChecklist();
    MApp.Inspection._settlePhoto = jest.fn();
    MApp.Inspection._photoSaved(7, {
      itemName: 'Painted Frame', size: '20 inch', photoSource: 'pool', photoColor: 'Red', photoUrl: '/erp/pool-photo/9?v=1'
    }, 'data:image/jpeg;base64,AAA', 'Photo saved.');
    const red = [...tileNamed('Painted Frame').querySelectorAll('.mb-insp-tile-shot')][1];
    expect(red.querySelector('img').getAttribute('src')).toBe('data:image/jpeg;base64,AAA');
  });

  test('stock shows once when every line has the same; otherwise on each line, red when short', async () => {
    await openChecklist();
    const spoke = tileNamed('Spoke 13G');
    expect(text(spoke.querySelector('.mb-insp-tile-head .mb-insp-stock'))).toBe('Stock 2000 Pcs');
    expect(lines(spoke)[0].querySelector('.mb-insp-stock')).toBeNull();

    const frame = tileNamed('Painted Frame');
    expect(frame.querySelector('.mb-insp-tile-head .mb-insp-stock')).toBeNull();
    const [blue, red] = lines(frame).map(l => l.querySelector('.mb-insp-stock'));
    expect(text(blue)).toBe('Pool · Blue 12 Pcs');
    expect(blue.classList.contains('is-short')).toBe(false);
    expect(red.classList.contains('is-short')).toBe(true);
    expect(text(red)).toContain('less than this lot needs');
  });

  test('every line has its remark button, and a remark shows on its line', async () => {
    const res = checklist();
    res.data.items[1].remark = { text: 'Torn cover', byName: 'Alex Doe', at: '' };
    await openChecklist(res);
    const seat = tileNamed('Seat');
    expect(seat.querySelectorAll('[data-insp-remark]')).toHaveLength(2);
    expect(lines(seat)[1].querySelector('.mb-insp-remark').textContent).toContain('Torn cover');

    MApp.Inspection.editRemark = jest.fn();
    lines(seat)[0].querySelector('[data-insp-remark]').click();
    expect(MApp.Inspection.editRemark).toHaveBeenCalledWith('seat white|blue');
  });

  test('a cleared lot shows its tiles with every box held', async () => {
    await openChecklist(checklist({ inspection: { status: 'cleared', stage: 'cleared', clearedByName: 'Alex', clearedByRole: 'Admin' } }));
    const boxes = [...body().querySelectorAll('.mb-insp-tile .mb-insp-check')];
    expect(boxes.length).toBe(5);
    expect(boxes.every(b => b.disabled)).toBe(true);
  });
});

describe('the screen and the tiles', () => {
  test('a phone keeps the list', async () => {
    tablet = false;
    await openChecklist();
    expect(body().querySelector('.mb-insp-tile')).toBeNull();
    expect(body().querySelectorAll('.mb-insp-row')).toHaveLength(5);
  });

  test('crossing into tiles redraws the open checklist, keeping the remarks being typed', async () => {
    tablet = false;
    MApp.Api.call = jest.fn(async name => (name === 'getInspectionLots' ? { success: true, data: [] } : checklist()));
    MApp.Api.mutate = jest.fn();
    await MApp.Inspection.open();
    await MApp.Inspection.openChecklist(7);
    document.getElementById('inspection-remarks').value = 'Two seats torn';

    tablet = true;
    listeners.forEach(fn => fn());
    expect(body().querySelectorAll('.mb-insp-tile')).toHaveLength(3);
    expect(document.getElementById('inspection-remarks').value).toBe('Two seats torn');
  });

  test('tiles are of medium size and keep the photo\'s shape', () => {
    const rule = sel => {
      const at = STYLES.indexOf(`${sel} {`);
      return STYLES.slice(at, STYLES.indexOf('}', at));
    };
    // Two across a 1280x800 tablet either way up, three on a wider screen.
    expect(rule('.mb-insp-list.mb-insp-tiles')).toContain('minmax(min(100%, 18.5rem), 1fr)');
    // A band of fixed height, the photo whole inside it.
    expect(rule('.mb-insp-tile-photo')).toContain('height: 9rem');
    expect(rule('.mb-insp-photo-tile img')).toContain('object-fit: contain');
    // The tablet test is the app's own.
    expect(STYLES).toContain('@media (min-width: 600px) and (min-height: 600px) {');
  });
});
