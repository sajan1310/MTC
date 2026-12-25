/**
 * A desktop form sends back which copy of the record it was filled from.
 *
 * The server refuses a save made from an older copy than the one it holds
 * (tests/erp/test_record_changed.py): one clerk's remark used to put another's
 * corrected quantity back. That only works if the version goes back as it
 * was when the form opened -- not as the list behind it has it by the time
 * Save is pressed -- and if a new record sends none.
 */

'use strict';

const { FORMS, mountDesktop, resetDesktop, flush, submit, sentBy, field } = require('./helpers/desktop_forms');

// The first test evaluates every desktop script; under the full parallel
// suite that alone can take longer than Jest's 5 s.
jest.setTimeout(30000);

const REFUSED = {
  success: false, data: { recordChanged: true },
  message: 'It has changed since you opened it. Nothing was saved.'
};

let hide;
let show;
let showToast;

beforeAll(() => {
  mountDesktop();
  showToast = App.Utils.showToast;
});

beforeEach(() => {
  ({ show, hide } = resetDesktop(REFUSED));
});

describe.each(FORMS)('%s', (name, list, record, open, create, formId, method, reader) => {
  test('a save carries the version the form was opened on, and a refusal leaves the form open', async () => {
    App.State[list] = [{ ...record, version: 'version-1' }];
    await open(App);
    await flush();
    // The list is read again behind the open form.
    App.State[list] = [{ ...record, version: 'version-2' }];
    const [owner, loader] = reader(App);
    const reload = jest.spyOn(owner, loader).mockImplementation(async () => {});
    try {
      await submit(formId);
      expect(sentBy(method)).toBeDefined();
      expect(sentBy(method).expectedVersion).toBe('version-1');
      expect(App.Utils.showToast.mock.calls.pop().slice(0, 2)).toEqual([REFUSED.message, true]);
      expect(hide).not.toHaveBeenCalled();
      expect(reload).toHaveBeenCalledTimes(1);
    } finally {
      reload.mockRestore();
    }
  });

  // The answer may have got lost on its way back: with the same contents
  // api.js gives it the same mutation id, and the server does it once.
  test('pressed again because no answer came, it stays open and sends exactly the same', async () => {
    App.State[list] = [{ ...record, version: 'version-1' }];
    await open(App);
    await flush();
    Api.mutate.mockRejectedValue(Object.assign(new Error('No answer came back from the server.'), { isNetworkError: true }));
    await submit(formId);
    await submit(formId);
    const calls = Api.mutate.mock.calls.filter(([m]) => m === method);
    expect(calls).toHaveLength(2);
    expect(calls[1]).toEqual(calls[0]);
    expect(hide).not.toHaveBeenCalled();
  });

  test('a new one opened after it has none', async () => {
    App.State[list] = [{ ...record, version: 'version-1' }];
    await open(App);
    await flush();
    expect(field(formId, 'expectedVersion')).toBe('version-1');
    await create(App);
    await flush();
    expect(field(formId, 'expectedVersion')).toBe('');
  });
});

describe('the recipe of a process, which the form reads as it opens', () => {
  const PROCESS = { processId: 'PRC-1', processName: 'Fitting', lotPrefix: 'FIT', outputItemName: 'Fitted', sequence: 1, active: true, version: 'version-1' };
  const names = () => [...document.querySelectorAll('#processComponentsBody tr')].length;

  beforeEach(() => { App.State.globalProcesses = [PROCESS]; });

  test('has a version of its own, sent back too', async () => {
    await App.Process.openEditModal(0);
    await submit('processForm');
    expect(sentBy('saveProcess')).toMatchObject({ expectedVersion: 'version-1', expectedRecipeVersion: 'recipe-1' });

    App.State.globalProcesses = [PROCESS]; // the refusal read the list again
    await App.Process.openDuplicateModal(0);
    await flush();
    expect(field('processForm', 'expectedRecipeVersion')).toBe('');
  });

  // Every process after it names that output, and has just changed too: a
  // list left as it was would have their next save refused.
  test.each([
    ['is read again when its output was renamed', 'Fitted Cycle', 1],
    ['is patched, not read again, after any other change', 'Fitted', 0]
  ])('and the list behind it %s', async (what, outputItemName, reads) => {
    await App.Process.openEditModal(0);
    Api.mutate.mockResolvedValue({ success: true, message: 'updated', data: { process: { ...PROCESS, outputItemName, version: 'version-2' } } });
    const reload = jest.spyOn(App.Process, 'loadData').mockImplementation(async () => {});
    const patch = jest.spyOn(App.Process, 'patchRowInPlace').mockReturnValue(true);
    try {
      await submit('processForm');
      expect(reload).toHaveBeenCalledTimes(reads);
      expect(patch).toHaveBeenCalledTimes(1 - reads);
    } finally {
      reload.mockRestore();
      patch.mockRestore();
    }
  });

  test.each([
    ['the connection drops', () => { throw new Error('Failed to fetch'); }],
    ['the server answers with an error', () => ({ success: false, data: null, message: 'Something went wrong on our end.' })]
  ])('is never saved without having been read: %s', async (why, answer) => {
    // The form is shared: it still holds the components of the last process.
    await App.Process.openEditModal(0);
    expect(names()).toBe(1);
    show.mockClear();

    App.State.globalProcesses = [{ ...PROCESS, processId: 'PRC-2', processName: 'Painting' }];
    const answered = Api.call;
    Api.call = jest.fn(async (method, ...args) => (method === 'getProcessComponentsData' ? answer() : answered(method, ...args)));
    await App.Process.openEditModal(0);
    await flush();
    expect(show).not.toHaveBeenCalled();
    expect(hide).toHaveBeenCalledWith('editProcessModal');
    expect(App.Utils.showToast.mock.calls.pop()[0]).toMatch(/^Could not load this process: /);
  });
});

test('a message stays up long enough to be read, and "saved" as briefly as before', () => {
  const delays = [];
  bootstrap.Toast = class {
    constructor(el, options) { delays.push(options.delay); }
    static getInstance() { return null; }
    show() {}
  };
  showToast.call(App.Utils, 'Bill V-7 saved.');
  showToast.call(App.Utils, 'Pick a vendor.', true);
  showToast.call(App.Utils, 'x'.repeat(150), true);
  showToast.call(App.Utils, `Saved. Warning: ${'x'.repeat(134)}`);
  expect(delays).toEqual([3000, 3000, 10500, 10500]);
});

test('a message straight after another takes its place, and leaves no error behind', async () => {
  // With the real Bootstrap: the first toast is taken down while it is still
  // coming up.
  global.bootstrap = require('../vendor/bootstrap-5.3.0.bundle.min.js');
  const errors = [];
  const caught = e => { errors.push(e.message); e.preventDefault(); };
  window.addEventListener('error', caught);
  showToast.call(App.Utils, 'Bill V-7 saved.');
  showToast.call(App.Utils, 'Pick a vendor.', true);
  await new Promise(resolve => setTimeout(resolve, 50));
  window.removeEventListener('error', caught);

  expect(errors).toEqual([]);
  expect([...document.getElementById('systemToast').classList]).toEqual(expect.arrayContaining(['bg-danger', 'show']));
});
