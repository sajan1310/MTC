/**
 * Item photos on the phone/tablet inspection checklist (asked 2026-10-29).
 *
 * Each row shows its item's photo beside the box -- its Items Master item's,
 * or for a Warehouse Pool row its pool item's in its bucket's colour
 * (2026-11-02, 2026-11-24); a tap shows it
 * full screen with "Change photo", and a row whose item has no photo shows a
 * camera to add one. The row is the box's label, so a tap on the photo must
 * never tick the item. A sheet with nothing to photograph looks as before.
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

function mount() {
  jest.resetModules();
  global.fetch = jest.fn();
  document.body.innerHTML = `
    <div id="mapp-sheet-backdrop"></div>
    ${sheet('sheet-inspection')}
    ${sheet('sheet-photo-viewer')}
    <div class="mb-toast-stack" id="mapp-toast-stack"></div>`;
  loadAsGlobal('api.js', 'Api');
  loadAsGlobal('mobile.js', 'MApp');
  MApp.Sheet._stack = [];
}

const item = (key, itemName, extra = {}) => ({
  key, itemName, size: '20 inch', color: '', narration: '', qty: 10, unit: 'Pcs',
  fingerprint: '10|', state: 'pending', result: null, previous: null,
  photoUrl: '', canSetPhoto: false, ...extra
});

function checklist(items) {
  return {
    success: true,
    data: {
      lot: { rowIdx: 7, lotNumber: 'LOT-PKG010-0047', date: '29/10/2026', processName: 'Packing Crysta',
        outputItemName: '14 inch Crysta', productName: '', qty: 60, status: 'In Progress', colors: [] },
      inspection: { status: 'in_progress', remarks: '', stage: 'partial' },
      items: items.map(i => ({ ...i })),
      removed: [],
      summary: { total: items.length, checked: 0, complete: false },
      inspector: { name: 'Store Keeper', roleLabel: 'Storekeeper' },
      canAcknowledge: false,
      canReturn: false
    }
  };
}

const SEAT = item('seat', 'Maharaja-SEAT', { photoUrl: '/erp/item-photo/12?v=40', canSetPhoto: true });
const BAG = item('bag', 'BAG-KIT---WHITE', { canSetPhoto: true });
const FRAME = item('frame', 'Fitted Frame 14 inch Crysta', { size: '', photoSource: 'pool', canSetPhoto: true });
// A row neither Items Master nor the Warehouse Pool knows.
const LOOSE = item('loose', 'Loose Part', { size: '', photoSource: '' });

const body = () => document.getElementById('inspection-body');
const rowOf = key => [...body().querySelectorAll('[data-insp-row]')].find(r => r.dataset.inspRow === key);
const tick = () => new Promise(resolve => setTimeout(resolve, 0));
// The messages on screen: { text, error, sticky, action } each.
const toasts = () => [...document.querySelectorAll('#mapp-toast-stack .mb-toast')].map(el => ({
  text: (el.querySelector('.mb-toast-text') || el).textContent,
  error: el.classList.contains('mb-toast-error'),
  sticky: el.classList.contains('mb-toast-sticky'),
  action: (el.querySelector('.mb-toast-action-btn') || {}).textContent || ''
}));

async function open(items) {
  MApp.Api.call = jest.fn(async () => checklist(items));
  MApp.Api.mutate = jest.fn();
  // jsdom loads no images: the server's small copy of a saved photo is
  // taken as loaded unless a test says otherwise.
  MApp.Inspection._loadThumb = jest.fn(async () => true);
  await MApp.Inspection.openChecklist(7);
}

describe('photos on the checklist', () => {
  beforeEach(mount);

  test('a photo beside its item, a camera where an item or a pool row has none, an empty slot for a row neither knows', async () => {
    await open([SEAT, BAG, FRAME, LOOSE]);
    expect(body().querySelector('.mb-insp-list').classList.contains('mb-insp-with-photos')).toBe(true);
    const img = rowOf('seat').querySelector('.mb-insp-photo img');
    expect(img.getAttribute('src')).toBe('/erp/item-photo/12?v=40&size=thumb');
    expect(img.getAttribute('loading')).toBe('lazy');
    expect(rowOf('bag').querySelector('.mb-insp-photo-add').getAttribute('aria-label'))
      .toBe('Add a photo of BAG-KIT---WHITE · 20 inch');
    expect(rowOf('frame').querySelector('.mb-insp-photo-add').getAttribute('aria-label'))
      .toBe('Add a photo of Fitted Frame 14 inch Crysta');
    expect(rowOf('loose').querySelector('.mb-insp-photo-none')).not.toBeNull();
    expect(body().querySelector('.mb-insp-thead').textContent).toContain('Photo');
  });

  test('a sheet with nothing to photograph looks as it did', async () => {
    await open([LOOSE]);
    expect(body().querySelector('.mb-insp-photo')).toBeNull();
    expect(body().querySelector('.mb-insp-list').classList.contains('mb-insp-with-photos')).toBe(false);
    expect(body().querySelector('.mb-insp-thead').textContent).not.toContain('Photo');
  });

  test('a tap on the photo shows it full screen, with Change photo, and does not tick the item', async () => {
    await open([SEAT, BAG]);
    rowOf('seat').querySelector('.mb-insp-photo').click();
    expect(document.getElementById('sheet-photo-viewer').classList.contains('open')).toBe(true);
    expect(document.getElementById('photo-viewer-img').getAttribute('src')).toBe('/erp/item-photo/12?v=40');
    expect(document.getElementById('photo-viewer-title').textContent).toBe('Maharaja-SEAT · 20 inch');
    expect(document.getElementById('photo-viewer-footer').hidden).toBe(false);
    expect(rowOf('seat').querySelector('.mb-insp-check').checked).toBe(false);
    expect(MApp.Api.mutate).not.toHaveBeenCalled();
  });

  test('the Items list\'s viewer keeps no Change photo button', async () => {
    MApp.PhotoViewer.open('data:image/png;base64,AAA', 'Item');
    expect(document.getElementById('photo-viewer-footer').hidden).toBe(true);
  });
});

describe('adding or changing a photo', () => {
  beforeEach(mount);

  test('the camera asks Take photo or gallery, and the photo is saved on the item', async () => {
    await open([SEAT, BAG]);
    MApp.Picker.open = jest.fn(async () => ({ value: 'camera' }));
    const file = new File(['x'], 'p.jpg', { type: 'image/jpeg' });
    MApp.Inspection._pickFile = jest.fn(async () => file);
    MApp.Util.resizeImageToBase64 = jest.fn(async () => 'data:image/jpeg;base64,NEW');
    MApp.Api.mutate = jest.fn(async () => ({
      success: true, message: 'Photo saved for BAG-KIT---WHITE 20 inch.',
      data: { key: 'bag', itemName: 'BAG-KIT---WHITE', size: '20 inch', photoUrl: '/erp/item-photo/13?v=2' }
    }));

    rowOf('bag').querySelector('.mb-insp-photo-add').click();
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(MApp.Picker.open.mock.calls[0][0].items.map(i => i.label)).toEqual(['Take photo', 'Choose from gallery']);
    expect(MApp.Inspection._pickFile).toHaveBeenCalledWith(true);
    expect(MApp.Util.resizeImageToBase64).toHaveBeenCalledWith(file, 800);
    expect(MApp.Api.mutate).toHaveBeenCalledWith('setInspectionItemPhoto', 7, 'bag', 'data:image/jpeg;base64,NEW');
    expect(rowOf('bag').querySelector('.mb-insp-photo img').getAttribute('src')).toBe('/erp/item-photo/13?v=2&size=thumb');
    expect(rowOf('bag').querySelector('.mb-insp-check').checked).toBe(false);
  });

  test('a new photo shows on every row of the same item and size', async () => {
    const seatRed = item('seat#2', 'Maharaja-SEAT', { color: 'Red', photoUrl: '/erp/item-photo/12?v=40', canSetPhoto: true });
    await open([SEAT, seatRed]);
    MApp.Api.mutate = jest.fn(async () => ({
      success: true, message: 'Photo saved.',
      data: { key: 'seat', itemName: 'Maharaja-SEAT', size: '20 inch', photoUrl: '/erp/item-photo/12?v=41' }
    }));
    await MApp.Inspection.savePhoto('seat', 'data:image/jpeg;base64,NEW');
    await tick();
    ['seat', 'seat#2'].forEach(key => {
      expect(rowOf(key).querySelector('.mb-insp-photo img').getAttribute('src')).toBe('/erp/item-photo/12?v=41&size=thumb');
    });
  });

  test('a pool photo shows on every pool row of the item in that colour, any size, and on no other colour or Items Master row', async () => {
    const frameRed = item('frame#red', 'Fitted Frame 14 inch Crysta', { size: '', color: 'Red', photoSource: 'pool', photoColor: 'Red', canSetPhoto: true });
    const frameRed14 = item('frame#red14', 'Fitted Frame 14 inch Crysta', { size: '14 inch', color: 'red', photoSource: 'pool', photoColor: 'red', canSetPhoto: true });
    const frameBlue = item('frame#blue', 'Fitted Frame 14 inch Crysta', { size: '', color: 'Blue', photoSource: 'pool', photoColor: 'Blue', canSetPhoto: true });
    const sameNameItem = item('frame-item', 'Fitted Frame 14 inch Crysta', { size: '', photoSource: 'stock', canSetPhoto: true });
    await open([frameRed, frameRed14, frameBlue, FRAME, sameNameItem]);
    MApp.Api.mutate = jest.fn(async () => ({
      success: true, message: 'Photo saved for Fitted Frame 14 inch Crysta · Red.',
      data: { key: 'frame#red', itemName: 'Fitted Frame 14 inch Crysta', size: '', photoSource: 'pool', photoColor: 'Red', photoUrl: '/erp/pool-photo/3?v=9' }
    }));
    await MApp.Inspection.savePhoto('frame#red', 'data:image/jpeg;base64,NEW');
    await tick();
    ['frame#red', 'frame#red14'].forEach(key => {
      expect(rowOf(key).querySelector('.mb-insp-photo img').getAttribute('src')).toBe('/erp/pool-photo/3?v=9&size=thumb');
    });
    // Blue, the no-colour row and the Items Master item keep what they had.
    ['frame#blue', 'frame', 'frame-item'].forEach(key => {
      expect(rowOf(key).querySelector('.mb-insp-photo img')).toBeNull();
    });
  });

  test('Change photo in the viewer starts the same choice', async () => {
    await open([SEAT]);
    MApp.Picker.open = jest.fn(async () => null);
    rowOf('seat').querySelector('.mb-insp-photo').click();
    document.getElementById('photo-viewer-change').click();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(document.getElementById('sheet-photo-viewer').classList.contains('open')).toBe(false);
    expect(MApp.Picker.open.mock.calls[0][0].title).toBe('Change photo');
  });

  test('a refusal is said, and stays said, and the row keeps its photo', async () => {
    await open([SEAT]);
    MApp.Api.mutate = jest.fn(async () => ({ success: false, message: 'Item photo is not a valid image.' }));
    await MApp.Inspection.savePhoto('seat', 'data:image/jpeg;base64,BAD');
    // The server said why; sending it again would not help, so no Try again.
    expect(toasts()).toEqual([{ text: 'Item photo is not a valid image.', error: true, sticky: true, action: '' }]);
    expect(rowOf('seat').querySelector('.mb-insp-photo img').getAttribute('src')).toBe('/erp/item-photo/12?v=40&size=thumb');
  });
});

// Asked 2026-12-06: the photo just taken shows in the row's thumbnail as
// soon as it is confirmed, not after the upload and the download of the
// server's copy.
describe('a new photo shows at once', () => {
  beforeEach(mount);

  const NEW = 'data:image/jpeg;base64,NEW';
  const BAG_RED = item('bag#red', 'BAG-KIT---WHITE', { color: 'Red', canSetPhoto: true });
  const BAG_SAVED = {
    success: true, message: 'Photo saved.',
    data: { key: 'bag', itemName: 'BAG-KIT---WHITE', size: '20 inch', photoUrl: '/erp/item-photo/13?v=2' }
  };

  // Opens the checklist and starts a photo of `key`; the save waits for
  // answer(), the server's small copy for thumbLoaded().
  async function takePhoto(items, key) {
    await open(items);
    MApp.Picker.open = jest.fn(async () => ({ value: 'camera' }));
    MApp.Inspection._pickFile = jest.fn(async () => new File(['x'], 'p.jpg', { type: 'image/jpeg' }));
    MApp.Util.resizeImageToBase64 = jest.fn(async () => NEW);
    const waits = {};
    MApp.Api.mutate = jest.fn(() => new Promise(resolve => { waits.answer = resolve; }));
    MApp.Inspection._loadThumb = jest.fn(() => new Promise(resolve => { waits.thumbLoaded = resolve; }));
    waits.choosing = MApp.Inspection.choosePhoto(key);
    await tick();
    return waits;
  }

  const photoOf = key => rowOf(key).querySelector('[data-insp-photo]');

  test('the photo shows on every row of it the moment it is shrunk, held busy until the save answers', async () => {
    await takePhoto([SEAT, BAG, BAG_RED], 'bag');
    expect(MApp.Api.mutate).toHaveBeenCalledWith('setInspectionItemPhoto', 7, 'bag', NEW);
    ['bag', 'bag#red'].forEach(key => {
      expect(photoOf(key).querySelector('img').getAttribute('src')).toBe(NEW);
      expect(photoOf(key).classList.contains('is-saving')).toBe(true);
      expect(photoOf(key).disabled).toBe(true);
      expect(photoOf(key).getAttribute('aria-label')).toBe('Saving the photo of BAG-KIT---WHITE · 20 inch');
    });
    // Another item's photo is untouched.
    expect(photoOf('seat').disabled).toBe(false);
    expect(photoOf('seat').querySelector('img').getAttribute('src')).toBe('/erp/item-photo/12?v=40&size=thumb');
  });

  test('once saved, this device\'s copy stays until the server\'s has loaded, then the server\'s shows', async () => {
    const waits = await takePhoto([BAG, BAG_RED], 'bag');
    waits.answer(BAG_SAVED);
    await waits.choosing;
    ['bag', 'bag#red'].forEach(key => {
      expect(photoOf(key).disabled).toBe(false);
      expect(photoOf(key).classList.contains('is-saving')).toBe(false);
      expect(photoOf(key).getAttribute('aria-label')).toMatch(/^View photo of /);
      expect(photoOf(key).querySelector('img').getAttribute('src')).toBe(NEW);
    });
    expect(MApp.Inspection._loadThumb).toHaveBeenCalledWith('/erp/item-photo/13?v=2');

    waits.thumbLoaded(true);
    await tick();
    ['bag', 'bag#red'].forEach(key => {
      expect(photoOf(key).querySelector('img').getAttribute('src')).toBe('/erp/item-photo/13?v=2&size=thumb');
    });
    expect(MApp.Inspection._photoLocal.size).toBe(0);
  });

  test('a server copy that will not load leaves this device\'s copy showing', async () => {
    const waits = await takePhoto([BAG], 'bag');
    waits.answer(BAG_SAVED);
    await waits.choosing;
    waits.thumbLoaded(false);
    await tick();
    expect(photoOf('bag').querySelector('img').getAttribute('src')).toBe(NEW);
    // A redraw still shows it, not an empty slot.
    MApp.Inspection.renderChecklist();
    expect(photoOf('bag').querySelector('img').getAttribute('src')).toBe(NEW);
  });

  test('a refused photo goes, and the row shows what it had', async () => {
    const seatBefore = '/erp/item-photo/12?v=40&size=thumb';
    const waits = await takePhoto([SEAT, BAG], 'seat');
    expect(photoOf('seat').querySelector('img').getAttribute('src')).toBe(NEW);
    waits.answer({ success: false, message: 'Item photo is not a valid image.' });
    await waits.choosing;
    expect(toasts().map(t => t.text)).toEqual(['Item photo is not a valid image.']);
    expect(photoOf('seat').querySelector('img').getAttribute('src')).toBe(seatBefore);
    expect(photoOf('seat').disabled).toBe(false);
    expect(MApp.Inspection._loadThumb).not.toHaveBeenCalled();
  });

  test('with no connection the camera comes back on a row that had no photo', async () => {
    await open([BAG]);
    MApp.Picker.open = jest.fn(async () => ({ value: 'camera' }));
    MApp.Inspection._pickFile = jest.fn(async () => new File(['x'], 'p.jpg', { type: 'image/jpeg' }));
    MApp.Util.resizeImageToBase64 = jest.fn(async () => NEW);
    // What the browser says when the connection drops.
    MApp.Api.mutate = jest.fn(async () => { throw Object.assign(new Error('Failed to fetch'), { isNetworkError: true }); });
    await MApp.Inspection.choosePhoto('bag');
    expect(toasts()).toEqual([{
      text: 'Photo of BAG-KIT---WHITE · 20 inch not saved: no connection.', error: true, sticky: true, action: 'Try again'
    }]);
    expect(photoOf('bag').classList.contains('mb-insp-photo-add')).toBe(true);
    expect(photoOf('bag').querySelector('img')).toBeNull();
  });

  test('a row redrawn while its photo is on its way -- a tick, a reload -- still shows it, busy', async () => {
    const waits = await takePhoto([BAG, SEAT], 'bag');
    MApp.Inspection.renderChecklist();
    expect(photoOf('bag').querySelector('img').getAttribute('src')).toBe(NEW);
    expect(photoOf('bag').disabled).toBe(true);

    // The checklist reloaded from the server meanwhile: the answer still
    // lands on its rows.
    await MApp.Inspection._loadChecklist();
    expect(photoOf('bag').querySelector('img').getAttribute('src')).toBe(NEW);
    waits.answer(BAG_SAVED);
    await waits.choosing;
    waits.thumbLoaded(true);
    await tick();
    expect(photoOf('bag').querySelector('img').getAttribute('src')).toBe('/erp/item-photo/13?v=2&size=thumb');
    expect(MApp.Inspection.data.items.find(i => i.key === 'bag').photoUrl).toBe('/erp/item-photo/13?v=2');
  });

  test('a photo still on its way does not show on another lot\'s checklist', async () => {
    const waits = await takePhoto([BAG], 'bag');
    MApp.Inspection.rowIdx = 8;
    await MApp.Inspection._loadChecklist();
    expect(photoOf('bag').querySelector('img')).toBeNull();
    expect(photoOf('bag').disabled).toBe(false);
    waits.answer(BAG_SAVED);
    await waits.choosing;
    // Saved on lot 7's row; this lot's row is left as it was.
    expect(photoOf('bag').querySelector('img')).toBeNull();
  });
});

// The tablet's camera (2026-11-24: "overloads or is slow and sometimes it
// crashes"): one photo at a time, and a way back when Android closes the
// app to give the camera its memory.
describe('the camera on a busy tablet', () => {
  beforeEach(() => {
    mount();
    sessionStorage.clear();
  });

  test('a second photo is not started while one is still being shrunk and saved', async () => {
    await open([SEAT, BAG]);
    MApp.Picker.open = jest.fn(async () => ({ value: 'camera' }));
    MApp.Inspection._pickFile = jest.fn(async () => new File(['x'], 'p.jpg', { type: 'image/jpeg' }));
    let finish;
    MApp.Util.resizeImageToBase64 = jest.fn(() => new Promise(resolve => { finish = resolve; }));
    MApp.Api.mutate = jest.fn(async () => ({
      success: true, message: 'Photo saved.',
      data: { key: 'bag', itemName: 'BAG-KIT---WHITE', size: '20 inch', photoUrl: '/erp/item-photo/13?v=2' }
    }));

    const first = MApp.Inspection.choosePhoto('bag');
    await tick();
    const button = rowOf('bag').querySelector('[data-insp-photo]');
    expect(button.classList.contains('is-busy')).toBe(true);
    expect(button.disabled).toBe(true);

    await MApp.Inspection.choosePhoto('seat');
    expect(MApp.Picker.open).toHaveBeenCalledTimes(1);

    finish('data:image/jpeg;base64,NEW');
    await first;
    expect(MApp.Api.mutate).toHaveBeenCalledTimes(1);
    expect(MApp.Inspection._photoBusy).toBe(false);
    expect(rowOf('bag').querySelector('.mb-insp-photo img').getAttribute('src')).toBe('/erp/item-photo/13?v=2&size=thumb');
  });

  test('a photo that cannot be read frees the camera for the next one', async () => {
    await open([SEAT, BAG]);
    MApp.Picker.open = jest.fn(async () => ({ value: 'gallery' }));
    MApp.Inspection._pickFile = jest.fn(async () => new File(['x'], 'p.jpg', { type: 'image/jpeg' }));
    MApp.Util.resizeImageToBase64 = jest.fn(async () => { throw new Error('That file is not a readable image.'); });
    MApp.Api.mutate = jest.fn(async () => ({ success: true }));

    await MApp.Inspection.choosePhoto('bag');

    expect(toasts()).toEqual([{
      text: 'The photo of BAG-KIT---WHITE · 20 inch could not be read, so it was not saved. Take it again.',
      error: true, sticky: true, action: ''
    }]);
    expect(MApp.Api.mutate).toHaveBeenCalledWith('noteInspectionPhoto', 7, 'bag', 'unreadable');
    expect(MApp.Inspection._photoBusy).toBe(false);
    expect(rowOf('bag').querySelector('[data-insp-photo]').disabled).toBe(false);
  });

  test('while the camera is open, the lot and item are noted; coming back clears the note', async () => {
    await open([SEAT, BAG]);
    MApp.Picker.open = jest.fn(async () => ({ value: 'camera' }));
    let returnFromCamera;
    MApp.Inspection._pickFile = jest.fn(() => new Promise(resolve => { returnFromCamera = resolve; }));

    const choosing = MApp.Inspection.choosePhoto('bag');
    await tick();
    expect(JSON.parse(sessionStorage.getItem('mapp.inspectionCamera'))).toEqual(
      expect.objectContaining({ rowIdx: 7, item: 'BAG-KIT---WHITE' })
    );

    returnFromCamera(null); // backed out of the camera
    await choosing;
    expect(sessionStorage.getItem('mapp.inspectionCamera')).toBeNull();
  });

  test('when Android closed the app for the camera, it reopens on that lot and says to take the photo again', async () => {
    sessionStorage.setItem('mapp.inspectionCamera', JSON.stringify({ rowIdx: 7, key: 'bag', item: 'BAG-KIT---WHITE', at: Date.now() - 60000 }));
    MApp.Inspection.open = jest.fn(async () => {});
    MApp.Inspection.openChecklist = jest.fn(async () => {});
    MApp.Api.mutate = jest.fn(async () => ({ success: true }));

    await MApp.Inspection.resumeAfterCamera();

    expect(MApp.Inspection.openChecklist).toHaveBeenCalledWith(7);
    // Until closed: it is said while the lot is still loading, when a 4 s
    // message was easily missed.
    expect(toasts()).toEqual([{
      text: 'The app was closed while the camera was open, so the photo of BAG-KIT---WHITE was not saved. Take it again.',
      error: true, sticky: true, action: ''
    }]);
    expect(MApp.Api.mutate).toHaveBeenCalledWith('noteInspectionPhoto', 7, 'bag', 'app_closed');
    expect(sessionStorage.getItem('mapp.inspectionCamera')).toBeNull();
  });

  test('a note left from long ago, or none at all, opens nothing', async () => {
    MApp.Inspection.openChecklist = jest.fn(async () => {});
    sessionStorage.setItem('mapp.inspectionCamera', JSON.stringify({ rowIdx: 7, item: 'X', at: Date.now() - 60 * 60 * 1000 }));
    await MApp.Inspection.resumeAfterCamera();
    await MApp.Inspection.resumeAfterCamera();
    expect(MApp.Inspection.openChecklist).not.toHaveBeenCalled();
    expect(sessionStorage.getItem('mapp.inspectionCamera')).toBeNull();
  });

  test('backing out of the camera ends the pick, and leaves no input behind', async () => {
    const picking = MApp.Util.pickImageFile(true);
    const input = document.querySelector('input[type="file"][capture="environment"]');
    expect(input).not.toBeNull();
    input.dispatchEvent(new Event('cancel'));
    await expect(picking).resolves.toBeNull();
    expect(document.querySelector('input[type="file"]')).toBeNull();
  });
});

// Asked 2026-12-10, after "photos were clicked but not all of them showed
// up, a few remained blank": every photo that had reached the server was
// saved; the others had stopped on the tablet, and the screen said nothing
// or flashed a message for 4 seconds.
describe('a photo that does not get there is said, and stays said', () => {
  beforeEach(() => {
    mount();
    sessionStorage.clear();
  });

  const NEW = 'data:image/jpeg;base64,NEW';
  const SAVED = {
    success: true, message: 'Photo saved for BAG-KIT---WHITE 20 inch.',
    data: { key: 'bag', itemName: 'BAG-KIT---WHITE', size: '20 inch', photoSource: 'stock', photoUrl: '/erp/item-photo/13?v=2' }
  };
  const settle = async () => { for (let i = 0; i < 6; i += 1) await tick(); };
  const photoOf = key => rowOf(key).querySelector('[data-insp-photo]');
  const noteCalls = () => MApp.Api.mutate.mock.calls.filter(c => c[0] === 'noteInspectionPhoto');
  const photoCalls = () => MApp.Api.mutate.mock.calls.filter(c => c[0] === 'setInspectionItemPhoto');

  // A checklist open on lot 7, a photo route picked, a file (or none) back
  // from it, and the shrink giving NEW.
  async function ready(items, { route = 'camera', file = new File(['x'], 'p.jpg', { type: 'image/jpeg' }) } = {}) {
    await open(items);
    MApp.Picker.open = jest.fn(async () => ({ value: route }));
    MApp.Inspection._pickFile = jest.fn(async () => file);
    MApp.Util.resizeImageToBase64 = jest.fn(async () => NEW);
  }

  test('the camera coming back with no photo says to tap OK in the camera, for a while, and notes it', async () => {
    await ready([BAG], { file: null });
    MApp.Api.mutate = jest.fn(async () => ({ success: true }));
    await MApp.Inspection.choosePhoto('bag');
    expect(toasts()).toEqual([{
      text: 'No photo came back from the camera for BAG-KIT---WHITE · 20 inch. After taking the picture, tap ✓ (OK) in the camera to keep it.',
      error: false, sticky: true, action: ''
    }]);
    expect(noteCalls()).toEqual([['noteInspectionPhoto', 7, 'bag', 'camera_no_photo']]);
    expect(photoCalls()).toEqual([]);
    expect(MApp.Inspection._photoBusy).toBeFalsy();
  });

  test('the gallery closed with none chosen says so briefly', async () => {
    await ready([BAG], { route: 'gallery', file: null });
    MApp.Api.mutate = jest.fn(async () => ({ success: true }));
    await MApp.Inspection.choosePhoto('bag');
    expect(toasts()).toEqual([{ text: 'No photo was chosen.', error: false, sticky: false, action: '' }]);
    expect(noteCalls()).toEqual([['noteInspectionPhoto', 7, 'bag', 'gallery_no_photo']]);
  });

  test('while a photo is on its way, the other cameras wait, and a tap on one says so', async () => {
    await ready([BAG, FRAME]);
    let answer;
    MApp.Api.mutate = jest.fn(() => new Promise(resolve => { answer = resolve; }));
    const first = MApp.Inspection.choosePhoto('bag');
    await tick();
    const list = body().querySelector('.mb-insp-list');
    expect(list.classList.contains('is-photo-busy')).toBe(true);
    // A redraw keeps it.
    MApp.Inspection.renderChecklist();
    expect(body().querySelector('.mb-insp-list').classList.contains('is-photo-busy')).toBe(true);

    photoOf('frame').click();
    await tick();
    expect(MApp.Picker.open).toHaveBeenCalledTimes(1);
    expect(toasts().map(t => t.text)).toEqual(['Wait a moment: the last photo is still being saved.']);

    answer(SAVED);
    await first;
    expect(body().querySelector('.mb-insp-list').classList.contains('is-photo-busy')).toBe(false);
  });

  test('Try again sends the same photo once more, with no new picture to take', async () => {
    await ready([BAG]);
    MApp.Api.mutate = jest.fn(async method => {
      if (method === 'setInspectionItemPhoto' && photoCalls().length === 1) {
        throw Object.assign(new Error('Failed to fetch'), { isNetworkError: true });
      }
      return method === 'setInspectionItemPhoto' ? SAVED : { success: true };
    });
    await MApp.Inspection.choosePhoto('bag');
    expect(photoOf('bag').classList.contains('mb-insp-photo-add')).toBe(true);
    expect(noteCalls()).toEqual([['noteInspectionPhoto', 7, 'bag', 'not_saved']]);

    document.querySelector('#mapp-toast-stack .mb-toast-action-btn').click();
    await settle();

    expect(photoCalls()).toEqual([
      ['setInspectionItemPhoto', 7, 'bag', NEW],
      ['setInspectionItemPhoto', 7, 'bag', NEW]
    ]);
    expect(MApp.Picker.open).toHaveBeenCalledTimes(1);
    expect(MApp.Inspection._pickFile).toHaveBeenCalledTimes(1);
    expect(MApp.Util.resizeImageToBase64).toHaveBeenCalledTimes(1);
    expect(photoOf('bag').querySelector('img').getAttribute('src')).toBe('/erp/item-photo/13?v=2&size=thumb');
    expect(toasts().filter(t => t.error)).toEqual([]);
    expect(MApp.Inspection._photoBusy).toBe(false);
  });

  test('Try again works from another lot too: the photo goes to its own lot', async () => {
    await ready([BAG]);
    MApp.Api.mutate = jest.fn(async method => {
      if (method === 'setInspectionItemPhoto' && photoCalls().length === 1) {
        throw Object.assign(new Error('Failed to fetch'), { isNetworkError: true });
      }
      return method === 'setInspectionItemPhoto' ? SAVED : { success: true };
    });
    await MApp.Inspection.choosePhoto('bag');
    MApp.Inspection.rowIdx = 8;
    await MApp.Inspection._loadChecklist();
    document.querySelector('#mapp-toast-stack .mb-toast-action-btn').click();
    await settle();
    expect(photoCalls()[1]).toEqual(['setInspectionItemPhoto', 7, 'bag', NEW]);
    // Lot 8's row is left as it was.
    expect(photoOf('bag').querySelector('img')).toBeNull();
  });

  test('a save that timed out but landed counts as saved', async () => {
    await ready([BAG]);
    MApp.Api.mutate = jest.fn(async method => {
      if (method === 'setInspectionItemPhoto') {
        throw Object.assign(new Error('The server did not respond within 45s.'), { isNetworkError: true, isTimeout: true });
      }
      return { success: true };
    });
    const landed = checklist([{ ...BAG, photoUrl: '/erp/item-photo/13?v=2' }]);
    MApp.Api.call = jest.fn(async () => landed);
    await MApp.Inspection.choosePhoto('bag');
    expect(MApp.Api.call).toHaveBeenLastCalledWith('getInspection', 7);
    expect(toasts()).toEqual([{ text: 'Photo saved for BAG-KIT---WHITE · 20 inch.', error: false, sticky: false, action: '' }]);
    expect(photoOf('bag').querySelector('img').getAttribute('src')).toBe('/erp/item-photo/13?v=2&size=thumb');
    expect(noteCalls()).toEqual([]);
  });

  test('a save that timed out and did not land is not saved, with Try again', async () => {
    await ready([BAG]);
    MApp.Api.mutate = jest.fn(async method => {
      if (method === 'setInspectionItemPhoto') {
        throw Object.assign(new Error('The server did not respond within 45s.'), { isNetworkError: true, isTimeout: true });
      }
      return { success: true };
    });
    await MApp.Inspection.choosePhoto('bag');
    expect(toasts()).toEqual([{
      text: 'Photo of BAG-KIT---WHITE · 20 inch not saved: the server did not answer.', error: true, sticky: true, action: 'Try again'
    }]);
  });

  test('a lapsed session says to sign in, without Try again', async () => {
    await ready([BAG]);
    MApp.Api.mutate = jest.fn(async method => {
      if (method === 'setInspectionItemPhoto') {
        throw Object.assign(new Error('Your session has expired. Please sign in again.'), { isHttpError: true, isAuthError: true, status: 401 });
      }
      return { success: true };
    });
    await MApp.Inspection.choosePhoto('bag');
    expect(toasts()).toEqual([{ text: 'Your session has expired. Please sign in again.', error: true, sticky: true, action: '' }]);
  });

  test('a new photo of the row takes its old "not saved" down', async () => {
    await ready([BAG]);
    let fail = true;
    MApp.Api.mutate = jest.fn(async method => {
      if (method === 'setInspectionItemPhoto' && fail) {
        fail = false;
        throw Object.assign(new Error('Failed to fetch'), { isNetworkError: true });
      }
      return method === 'setInspectionItemPhoto' ? SAVED : { success: true };
    });
    await MApp.Inspection.choosePhoto('bag');
    expect(toasts().filter(t => t.error)).toHaveLength(1);
    await MApp.Inspection.choosePhoto('bag');
    expect(toasts().filter(t => t.error)).toEqual([]);
  });

  test('a message that stays: × takes it down, and a timed one goes by itself', () => {
    jest.useFakeTimers();
    try {
      MApp.Toast.sticky('Stays.', { type: 'error' });
      MApp.Toast.sticky('Goes.', { timeout: 12000 });
      jest.advanceTimersByTime(11999);
      expect(toasts().map(t => t.text)).toEqual(['Stays.', 'Goes.']);
      jest.advanceTimersByTime(1);
      expect(toasts().map(t => t.text)).toEqual(['Stays.']);
      jest.advanceTimersByTime(60000);
      expect(toasts().map(t => t.text)).toEqual(['Stays.']);
      const close = document.querySelector('#mapp-toast-stack .mb-toast-close');
      expect(close.getAttribute('aria-label')).toBe('Close this message');
      close.click();
      expect(toasts()).toEqual([]);
    } finally {
      jest.useRealTimers();
    }
  });

  test('a photo goes to the lot it was taken on, even if another lot was opened while it was shrunk', async () => {
    await ready([BAG]);
    let finish;
    MApp.Util.resizeImageToBase64 = jest.fn(() => new Promise(resolve => { finish = resolve; }));
    MApp.Api.mutate = jest.fn(async () => SAVED);
    const choosing = MApp.Inspection.choosePhoto('bag');
    await tick();
    MApp.Inspection.rowIdx = 8;
    await MApp.Inspection._loadChecklist();
    finish(NEW);
    await choosing;
    expect(photoCalls()).toEqual([['setInspectionItemPhoto', 7, 'bag', NEW]]);
    // Lot 8's row of the same key never showed it.
    expect(photoOf('bag').querySelector('img')).toBeNull();
  });
});

describe('a tick never puts back a row\'s old photo', () => {
  beforeEach(mount);

  test('a tick answered after a photo was saved, but read before it, leaves the new photo', async () => {
    await open([BAG]);
    let photoAnswer;
    let tickAnswer;
    MApp.Api.mutate = jest.fn(method => new Promise(resolve => {
      if (method === 'setInspectionItemPhoto') photoAnswer = resolve;
      else tickAnswer = resolve;
    }));
    MApp.Picker.open = jest.fn(async () => ({ value: 'camera' }));
    MApp.Inspection._pickFile = jest.fn(async () => new File(['x'], 'p.jpg', { type: 'image/jpeg' }));
    MApp.Util.resizeImageToBase64 = jest.fn(async () => 'data:image/jpeg;base64,NEW');

    const choosing = MApp.Inspection.choosePhoto('bag');
    await tick();
    const ticking = MApp.Inspection.toggle('bag');
    await tick();
    photoAnswer({ success: true, message: 'Photo saved.',
      data: { key: 'bag', itemName: 'BAG-KIT---WHITE', size: '20 inch', photoSource: 'stock', photoUrl: '/erp/item-photo/77?v=2' } });
    await choosing;
    tickAnswer({ success: true, message: '', data: {
      item: { ...BAG, state: 'checked', photoUrl: '', photoSource: 'stock', canSetPhoto: true },
      summary: { total: 1, checked: 1, complete: true }, stage: 'complete'
    } });
    await ticking;

    const row = MApp.Inspection.data.items[0];
    expect(row.state).toBe('checked');
    expect(row.photoUrl).toBe('/erp/item-photo/77?v=2');
    expect(rowOf('bag').querySelector('.mb-insp-photo img').getAttribute('src')).toBe('/erp/item-photo/77?v=2&size=thumb');
    expect(rowOf('bag').querySelector('.mb-insp-check').checked).toBe(true);
  });
});

describe('a thumbnail that will not load', () => {
  beforeEach(mount);

  test('is tried once more, then shows a reload sign, and a tap loads it again', async () => {
    await open([SEAT]);
    MApp.Inspection.THUMB_RETRY_MS = 0;
    const src = '/erp/item-photo/12?v=40&size=thumb';
    const button = () => rowOf('seat').querySelector('[data-insp-photo]');

    button().querySelector('img').dispatchEvent(new Event('error'));
    await tick();
    const again = button().querySelector('img');
    expect(again).not.toBeNull();
    expect(again.getAttribute('src')).toBe(src);
    expect(button().classList.contains('is-failed')).toBe(false);

    again.dispatchEvent(new Event('error'));
    expect(button().querySelector('img')).toBeNull();
    expect(button().classList.contains('is-failed')).toBe(true);
    expect(button().querySelector('svg')).not.toBeNull();
    expect(button().getAttribute('aria-label')).toBe('The photo of Maharaja-SEAT · 20 inch did not load. Tap to load it again.');

    // A tap loads it again rather than opening an empty viewer.
    button().click();
    expect(document.getElementById('sheet-photo-viewer').classList.contains('open')).toBe(false);
    expect(button().classList.contains('is-failed')).toBe(false);
    expect(button().querySelector('img').getAttribute('src')).toBe(src);
  });

  test('a row redrawn meanwhile is left alone by the old retry', async () => {
    await open([SEAT]);
    MApp.Inspection.THUMB_RETRY_MS = 0;
    rowOf('seat').querySelector('[data-insp-photo] img').dispatchEvent(new Event('error'));
    MApp.Inspection.renderChecklist();
    await tick();
    expect(rowOf('seat').querySelectorAll('[data-insp-photo] img')).toHaveLength(1);
  });
});
