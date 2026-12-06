/**
 * Editing a process on the phone keeps its Primary Axis and Dispatch
 * Differentiator (../mobile.js, MApp.Process.save).
 *
 * The phone's Process form edits the header and the Common stock-item rows
 * only; pool rows and colour sub-groups ride along untouched. It never sent
 * primaryColorAxis or dispatchDifferentiator, though, and saveProcess reads a
 * missing one as blank: every phone edit wiped the Dispatch Differentiator,
 * and any process with two or more Color Axes was refused with "pick which
 * one is Primary Axis" -- on a screen with no such picker (reported
 * 2026-12-06 alongside the desktop form's missing picker).
 */

'use strict';

const fs = require('fs');
const path = require('path');

function loadAsGlobal(relPath, exportName) {
  const code = fs
    .readFileSync(path.join(__dirname, '..', relPath), 'utf8')
    .replace(new RegExp(`^const ${exportName} = `, 'm'), `global.${exportName} = `);
  // eslint-disable-next-line no-eval
  eval(code);
}

const POOL_ROWS = [
  { itemName: 'Painted Frame 26', size: '', narration: '', qtyPerUnit: 1, unit: '', remarks: '', sourceType: 'POOL', colorGroup: 'COMMON', colorAxis: '' },
  { itemName: 'Rim 26', size: '', narration: '', qtyPerUnit: 1, unit: '', remarks: '', sourceType: 'POOL', colorGroup: 'COMMON', colorAxis: '' },
];

function mount(process, { primaryRequired = true } = {}) {
  jest.resetModules();
  global.fetch = jest.fn();
  document.body.innerHTML = `
    <div id="mapp-sheet-backdrop"></div>
    <div class="mb-sheet" id="sheet-process-form">
      <input id="process-form-name" value="Fitting">
      <input id="process-form-prefix" value="FIT">
      <input id="process-form-output" value="Fitted Cycle 26">
      <input id="process-form-sequence" value="3">
      <input id="process-form-type" value="">
      <input type="checkbox" id="process-form-final">
      <input type="checkbox" id="process-form-active" checked>
      <textarea id="process-form-remarks"></textarea>
      <button id="process-form-save-btn">Save Process</button>
    </div>
    <div class="mb-toast-stack" id="mapp-toast-stack"></div>`;
  loadAsGlobal('api.js', 'Api');
  loadAsGlobal('mobile.js', 'MApp');
  MApp.Sheet._stack = [];
  Api.mutateWithId = jest.fn(async () => ({ success: true, data: { processId: process.processId } }));
  MApp.Api.call = jest.fn(async method => (method === 'previewProcessColorAxes'
    ? { success: true, data: { axes: [], primaryRequired } }
    : { success: false }));
  MApp.Process.open = jest.fn();

  // The state MApp.Process.openForm leaves behind for this process.
  MApp.Process.editingProcess = process;
  MApp.Process.preservedComponents = POOL_ROWS.map(r => ({ ...r }));
  MApp.Process.preservedColorLinks = [];
  MApp.Process.lines = [{ itemName: 'Spoke', size: '26', unit: 'Pcs', qtyPerUnit: 36, remarks: '' }];
}

const sentForm = () => Api.mutateWithId.mock.calls[0][2];
const toastText = () => document.getElementById('mapp-toast-stack').textContent;

const SAVED = {
  processId: 'PRC-9', processName: 'Fitting', primaryColorAxis: 'Rim 26', dispatchDifferentiator: 'Painted Frame 26',
};

test('an edit resends the saved Primary Axis and Dispatch Differentiator', async () => {
  mount(SAVED);
  await MApp.Process.save();

  expect(Api.mutateWithId).toHaveBeenCalledTimes(1);
  expect(Api.mutateWithId.mock.calls[0][0]).toBe('saveProcess');
  expect(sentForm().primaryColorAxis).toBe('Rim 26');
  expect(sentForm().dispatchDifferentiator).toBe('Painted Frame 26');
  // A saved Primary Axis is already the answer: nothing to ask.
  expect(MApp.Api.call).not.toHaveBeenCalledWith('previewProcessColorAxes', expect.anything(), expect.anything());
});

test('no saved Primary Axis on a process that needs one: says to set it on the computer, sends nothing', async () => {
  mount({ ...SAVED, primaryColorAxis: '' }, { primaryRequired: true });
  await MApp.Process.save();

  expect(MApp.Api.call).toHaveBeenCalledWith('previewProcessColorAxes', 'PRC-9', expect.arrayContaining([
    expect.objectContaining({ itemName: 'Rim 26', sourceType: 'POOL' }),
  ]));
  expect(Api.mutateWithId).not.toHaveBeenCalled();
  expect(toastText()).toMatch(/Primary Axis/);
  expect(toastText()).toMatch(/computer/);
});

test('no saved Primary Axis and only one colour axis: saves as before', async () => {
  mount({ ...SAVED, primaryColorAxis: '' }, { primaryRequired: false });
  await MApp.Process.save();

  expect(Api.mutateWithId).toHaveBeenCalledTimes(1);
  expect(sentForm().primaryColorAxis).toBe('');
});
