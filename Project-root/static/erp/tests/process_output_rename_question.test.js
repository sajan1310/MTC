/**
 * A new Output Item Name on a saved process is asked about before it is saved
 * (../process.js and ../mobile.js, renameAgreed).
 *
 * On 23 December 2026 "Painted Frame Orbit Sports 12 inch" was typed over
 * with a Holiday name to make a new process. The save took it for a rename:
 * Orbit's stock, lots and recipes all became Holiday's, and the new Holiday
 * fitting process offered Orbit's colours.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { mountDesktop, resetDesktop, submit, flush } = require('./helpers/desktop_forms');

jest.setTimeout(30000);

const QUESTION = '"Painted Frame Orbit" will be renamed to "Painted Frame Holiday" everywhere:\n- 17 lots';
const PROCESS = {
  processId: 'PRC-1036', processName: 'Frame Painting Orbit', lotPrefix: 'PNT', outputItemName: 'Painted Frame Orbit',
  sequence: 2, active: true, primaryColorAxis: '', dispatchDifferentiator: '', version: 'v1'
};

// What each screen's form does with the name now typed, and what came of it.
const SCREENS = {
  desktop: {
    mount: () => mountDesktop(),
    async open(answer) {
      resetDesktop({ success: true, message: 'saved', data: {} });
      App.State.globalProcesses = [{ ...PROCESS }];
      App.State.filteredProcesses = [];
      App.Process.loadData = jest.fn(async () => {});
      const read = Api.call;
      Api.call = jest.fn(async (method, ...args) => (method === 'getOutputRenameQuestion' ? answer() : read(method, ...args)));
      App.Utils.confirmAction = jest.fn();
      await App.Process.openEditModal(0);
      await flush();
    },
    async save(name) {
      document.getElementById('processFormOutputItemName').value = name;
      await submit('processForm');
      await flush();
    },
    lookups: () => Api.call.mock.calls.filter(([m]) => m === 'getOutputRenameQuestion').map(([, ...args]) => args),
    sent: () => Api.mutate.mock.calls.filter(([m]) => m === 'saveProcess').map(([, form]) => form),
    asked: () => App.Utils.confirmAction.mock.calls.map(([text]) => text),
    willSay: () => {},
    async agree() { App.Utils.confirmAction.mock.calls[0][1](); await flush(); },
    told: () => App.Utils.showToast.mock.calls.map(([text]) => text).join(' '),
    canSaveAgain: () => !document.getElementById('processSubmitBtn').disabled
  },
  phone: {
    mount: () => {},
    async open(answer) {
      global.fetch = jest.fn();
      document.body.innerHTML = `
        <div id="mapp-sheet-backdrop"></div>
        <div class="mb-sheet" id="sheet-process-form">
          <input id="process-form-name" value="Frame Painting Orbit"><input id="process-form-prefix" value="PNT">
          <input id="process-form-output"><input id="process-form-sequence" value="2"><input id="process-form-type" value="">
          <input type="checkbox" id="process-form-final"><input type="checkbox" id="process-form-active" checked>
          <textarea id="process-form-remarks"></textarea><button id="process-form-save-btn">Save Process</button>
        </div>
        <div class="mb-toast-stack" id="mapp-toast-stack"></div>`;
      for (const [file, name] of [['api.js', 'Api'], ['mobile.js', 'MApp']]) {
        const code = fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
        // eslint-disable-next-line no-eval
        eval(code.replace(new RegExp(`^const ${name} = `, 'm'), `global.${name} = `));
      }
      MApp.Sheet._stack = [];
      Api.mutateWithId = jest.fn(async () => ({ success: true, data: {} }));
      MApp.Api.call = jest.fn(async () => answer());
      Object.assign(MApp.Process, { open: jest.fn(), editingProcess: { ...PROCESS }, preservedComponents: [], preservedColorLinks: [], lines: [] });
      window.confirm = jest.fn(() => false);
    },
    async save(name) {
      document.getElementById('process-form-output').value = name;
      await MApp.Process.save();
    },
    lookups: () => MApp.Api.call.mock.calls.filter(([m]) => m === 'getOutputRenameQuestion').map(([, ...args]) => args),
    sent: () => Api.mutateWithId.mock.calls.filter(([m]) => m === 'saveProcess').map(([, , form]) => form),
    asked: () => window.confirm.mock.calls.map(([text]) => text),
    willSay: yes => { window.confirm = jest.fn(() => yes); },
    async agree() {},
    told: () => document.getElementById('mapp-toast-stack').textContent,
    canSaveAgain: () => !document.getElementById('process-form-save-btn').disabled
  }
};

describe.each(Object.keys(SCREENS))('%s', name => {
  const screen = SCREENS[name];
  const ask = () => ({ success: true, data: { question: QUESTION } });
  beforeAll(() => screen.mount());

  test('another name: asks in the server\'s words, and cancelling saves nothing', async () => {
    await screen.open(ask);
    await screen.save('Painted Frame Holiday');

    expect(screen.lookups()).toEqual([['PRC-1036', 'Painted Frame Holiday']]);
    expect(screen.asked()).toEqual([QUESTION]);
    expect(screen.sent()).toEqual([]);
    expect(screen.canSaveAgain()).toBe(true);
  });

  test('agreed: saved once, under the new name', async () => {
    await screen.open(ask);
    screen.willSay(true);
    await screen.save('Painted Frame Holiday');
    await screen.agree();

    expect(screen.sent().map(f => [f.processId, f.outputItemName])).toEqual([['PRC-1036', 'Painted Frame Holiday']]);
  });

  test('nothing goes by the old name yet: saved without a question', async () => {
    await screen.open(() => ({ success: true, data: { question: '' } }));
    await screen.save('Painted Frame Holiday');

    expect(screen.asked()).toEqual([]);
    expect(screen.sent()).toHaveLength(1);
  });

  test.each(['Painted Frame Orbit', 'PAINTED FRAME ORBIT'])('the same name (%s): nothing to look up', async same => {
    await screen.open(ask);
    await screen.save(same);

    expect(screen.lookups()).toEqual([]);
    expect(screen.sent()).toHaveLength(1);
  });

  test.each([
    ['refused', () => ({ success: false, message: 'Server busy' })],
    ['lost', () => { throw new Error('No connection'); }]
  ])('the lookup is %s: says so and saves nothing', async (_, answer) => {
    await screen.open(answer);
    await screen.save('Painted Frame Holiday');

    expect(screen.told()).toMatch(/Not saved/);
    expect(screen.sent()).toEqual([]);
    expect(screen.canSaveAgain()).toBe(true);
  });
});
