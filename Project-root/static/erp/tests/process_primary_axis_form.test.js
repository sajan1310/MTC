/**
 * The Process form's Primary Axis picker (../process.js).
 *
 * Reported 2026-12-06: "unable to create a new process because the Primary
 * Axis dropdown didn't appear -- happening with existing processes too".
 *
 * save_process works out the Color Axes from the recipe it is SENT, and
 * refuses a blank Primary Axis once there are two or more. The form built
 * its picker from the SAVED recipe instead (getProcessColorAxes): nothing at
 * all for a new process, and the old axes for an edit that had just added a
 * Pool row. Two pool-sourced components with colour history therefore got
 * "pick which one is Primary Axis" back from the server, with no picker on
 * screen to pick from.
 *
 * The form now asks previewProcessColorAxes -- the server's own computation,
 * run on the unsaved recipe -- whenever a pool row changes, and once more
 * before Save.
 */

'use strict';

const fs = require('fs');
const path = require('path');

// Every test parses the whole Products & Processes partial and evaluates
// process.js afresh; under the full parallel suite the first can pass 5 s.
jest.setTimeout(30000);

const HTML_ESCAPE_MAP = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const PARTIAL = path.join(__dirname, '..', '..', '..', 'templates', 'erp', 'partials', 'products_processes.html');

const FRAME = { key: 'pool:painted frame 26', label: 'Painted Frame 26', colors: ['Black', 'Blue'], source: 'pool' };
const RIM = { key: 'pool:rim 26', label: 'Rim 26', colors: ['Green', 'Red'], source: 'pool' };

// The server's answer for a given recipe: one pool axis per POOL row whose
// item is one of the two above -- what previewProcessColorAxes returns when
// both upstream items carry two colours in the Warehouse Pool.
function previewFor(components) {
  const names = new Set((components || [])
    .filter(c => c.sourceType === 'POOL')
    .map(c => c.itemName.toLowerCase()));
  const axes = [FRAME, RIM].filter(a => names.has(a.label.toLowerCase()));
  return { axes, primaryRequired: axes.length >= 2 };
}

function mount({ savedComponents = [] } = {}) {
  document.body.innerHTML = fs.readFileSync(PARTIAL, 'utf8');
  global.escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, ch => HTML_ESCAPE_MAP[ch]);
  global.toNumber = (value, fallback = 0) => {
    const n = Number(value);
    return Number.isFinite(n) ? n : fallback;
  };
  global.bootstrap = { Modal: { getOrCreateInstance: () => ({ show() {}, hide() {} }) } };
  // Scrolling and focus are layout calls jsdom doesn't implement.
  window.HTMLElement.prototype.scrollIntoView = jest.fn();

  global.Api = {
    call: jest.fn(async (method, ...args) => {
      if (method === 'previewProcessColorAxes') return { success: true, data: previewFor(args[1]) };
      if (method === 'getProcessComponentsData') return { success: true, data: savedComponents };
      if (method === 'getProcessColorAxes') throw new Error('the form must not read the saved recipe\'s axes');
      return { success: true, data: [] };
    }),
    mutate: jest.fn(async () => ({ success: false, message: 'captured' })),
  };

  const asyncNoop = async () => {};
  global.App = {
    State: {
      globalItems: [], globalColors: [], globalProcessTypes: [], globalModels: [],
      globalProcesses: [
        { processId: 'PRC-9', processName: 'Fitting', sequence: 3, lotPrefix: 'FIT', outputItemName: 'Fitted Cycle 26',
          isFinalStage: false, active: true, remarks: '', processType: '',
          // Saved in a different case from the axis label, as old rows can be.
          primaryColorAxis: 'rim 26', dispatchDifferentiator: '' },
      ],
      filteredProcesses: [],
    },
    Utils: {
      sameText: (a, b) => String(a ?? '').trim().toLowerCase() === String(b ?? '').trim().toLowerCase(),
      getSizeFromOutputItemName: () => '26',
      getModelFromOutputItemName: () => 'General',
      PROCESS_SIZE_LIST: [],
      setFormButtonsForMode: () => {},
      keepVersion: () => {},
      setSavedChoice: () => {},
      tableLoading: () => {},
      tableError: () => {},
      showToast: jest.fn(),
    },
    Color: { ensureLoaded: asyncNoop },
    ProcessType: { ensureLoaded: asyncNoop, populateSelect: () => {} },
    Nav: { clear: () => {}, register: () => {} },
  };

  const code = fs.readFileSync(path.join(__dirname, '..', 'process.js'), 'utf8');
  // eslint-disable-next-line no-eval
  eval(code);
  document.dispatchEvent(new Event('DOMContentLoaded'));
}

const flush = () => new Promise(resolve => setTimeout(resolve, 0));
const wrapper = () => document.getElementById('processPrimaryColorAxisWrapper');
const picker = () => document.getElementById('processPrimaryColorAxis');
const optionValues = () => Array.from(picker().options).map(o => o.value).filter(Boolean);

function poolRow(itemName) {
  return { itemName, size: '', narration: '', qtyPerUnit: 1, unit: '', remarks: '', sourceType: 'POOL', colorGroup: 'COMMON', colorAxis: '' };
}

function fillHeader() {
  document.getElementById('processFormName').value = 'Fitting Copy';
  document.getElementById('processFormLotPrefix').value = 'FTC';
  document.getElementById('processFormSequence').value = '3';
  document.getElementById('processFormOutputItemName').value = 'Fitted Cycle 26 B';
}

async function submit() {
  document.getElementById('processForm').onsubmit(new Event('submit'));
  await flush();
  await flush();
}

afterEach(() => {
  delete global.App;
  delete global.Api;
});

describe('Primary Axis picker on a new process', () => {
  test('appears once two Pool rows bring in two colour axes', async () => {
    mount();
    await App.Process.openCreateModal();
    expect(wrapper().style.display).toBe('none');

    // What picking a Pool item does: the row gets its item, then
    // showPoolColorHint re-scans the form (refreshUpstreamColorCombos).
    App.Process.addComponentRow(poolRow(FRAME.label));
    App.Process.addComponentRow(poolRow(RIM.label));
    await App.Process.refreshUpstreamColorCombos();
    await flush();

    expect(Api.call).toHaveBeenCalledWith('previewProcessColorAxes', '', expect.arrayContaining([
      expect.objectContaining({ itemName: FRAME.label, sourceType: 'POOL' }),
      expect.objectContaining({ itemName: RIM.label, sourceType: 'POOL' }),
    ]));
    expect(wrapper().style.display).toBe('');
    expect(optionValues()).toEqual([FRAME.label, RIM.label]);
    expect(picker().required).toBe(true);
  });

  test('Save asks again, shows the picker and sends nothing until one is chosen', async () => {
    mount();
    await App.Process.openCreateModal();
    fillHeader();
    // Rows that arrived without a re-scan: Save must still catch them.
    App.Process.addComponentRow(poolRow(FRAME.label));
    App.Process.addComponentRow(poolRow(RIM.label));
    expect(wrapper().style.display).toBe('none');

    await submit();

    expect(wrapper().style.display).toBe('');
    expect(Api.mutate).not.toHaveBeenCalled();
    expect(App.Utils.showToast).toHaveBeenCalledWith(expect.stringContaining('Primary Axis'), true);
    expect(document.getElementById('processSubmitBtn').disabled).toBe(false);

    picker().value = RIM.label;
    await submit();

    expect(Api.mutate).toHaveBeenCalledTimes(1);
    const [method, formData] = Api.mutate.mock.calls[0];
    expect(method).toBe('saveProcess');
    expect(formData.primaryColorAxis).toBe(RIM.label);
  });

  test('one colour axis needs no choice: no picker, and Save goes straight through', async () => {
    mount();
    await App.Process.openCreateModal();
    fillHeader();
    App.Process.addComponentRow(poolRow(FRAME.label));
    await App.Process.refreshUpstreamColorCombos();
    await flush();

    expect(wrapper().style.display).toBe('none');
    await submit();
    expect(Api.mutate).toHaveBeenCalledTimes(1);
  });
});

describe('Primary Axis picker on an existing process', () => {
  test('opens on its saved Primary Axis, matched whatever its case', async () => {
    mount({ savedComponents: [poolRow(FRAME.label), poolRow(RIM.label)] });
    await App.Process.openEditModal(0);
    await flush();

    expect(wrapper().style.display).toBe('');
    expect(picker().value).toBe(RIM.label);
  });

  test('appears when an edit adds the second Pool row, before anything is saved', async () => {
    mount({ savedComponents: [poolRow(FRAME.label)] });
    await App.Process.openEditModal(0);
    await flush();
    expect(wrapper().style.display).toBe('none');

    App.Process.addComponentRow(poolRow(RIM.label));
    await App.Process.refreshUpstreamColorCombos();
    await flush();

    expect(Api.call).toHaveBeenCalledWith('previewProcessColorAxes', 'PRC-9', expect.any(Array));
    expect(wrapper().style.display).toBe('');
    expect(optionValues()).toEqual([FRAME.label, RIM.label]);
  });
});
