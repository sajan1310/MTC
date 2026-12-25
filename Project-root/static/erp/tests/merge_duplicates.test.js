/**
 * Items Master -- Merge Duplicates lists the pairs and merges the ticked ones.
 *
 * It asked "Scan Item Master for duplicates?" and then merged every item
 * whose name is the start of a slightly longer one, without naming any: Bolt
 * M6 (500 on hand) and Bolt M6x2 (300) became one item with 800. The server's
 * half is in tests/erp/test_items.py.
 */

'use strict';

const fs = require('fs');
const path = require('path');

const read = f => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
const PARTIAL = f => fs.readFileSync(
  path.join(__dirname, '..', '..', '..', 'templates', 'erp', 'partials', f), 'utf8');

const item = (id, name, size, currentStock) => ({ id, name, size, currentStock, baseUnit: 'Pcs' });
const PAIRS = [
  { remove: item(1, 'Bolt M6', '', 500), keep: item(2, 'Bolt M6x2', '', 300), sameName: false },
  { remove: item(3, 'Chain Cov', '24"', null), keep: item(4, 'Chain Cover', '24"', 60), sameName: false },
  { remove: item(6, ' Hub ', 'L', 7), keep: item(5, 'Hub', 'L', 100), sameName: true }
];
const named = ({ id, name, size }) => ({ id, name, size });
const sent = pair => ({ keep: named(pair.keep), remove: named(pair.remove) });

function loadItems() {
  eval([
    read('api.js').replace(/^const Api = /m, 'global.Api = '),
    'global.escapeHtml = escapeHtml;',
    'global.formatQty = formatQty;'
  ].join('\n'));
  eval([
    read('core.js').replace(/^const App = /m, 'global.App = '),
    'global.setDisabled = setDisabled;'
  ].join('\n'));
  eval(read('items.js'));
}

describe('Merge Duplicates', () => {
  let answer;
  const boxes = () => [...document.querySelectorAll('.merge-duplicate-chk')];
  const button = () => document.getElementById('btnMergeTicked');
  const tick = i => {
    boxes()[i].checked = !boxes()[i].checked;
    boxes()[i].onchange();
  };

  beforeEach(() => {
    jest.resetModules();
    document.body.innerHTML = PARTIAL('items.html');
    loadItems();
    global.safeModalShow = jest.fn();
    global.safeModalHide = jest.fn();
    App.Utils.showToast = jest.fn();
    App.Utils.confirmAction = jest.fn((_message, yes) => { answer = yes(); });
    App.Item.loadData = jest.fn(async () => {});
    Api.call = jest.fn(async () => ({ success: true, data: PAIRS, message: '' }));
    Api.mutate = jest.fn(async () => ({ success: true, data: { merged: 1 }, message: 'Merged.' }));
  });

  afterEach(() => { delete global.App; delete global.Api; });

  test('it shows what looks alike, with what is on hand, and merges nothing', async () => {
    await App.Item.mergeDuplicates();

    expect(Api.call).toHaveBeenCalledWith('getDuplicateItems');
    expect(safeModalShow).toHaveBeenCalledWith('mergeDuplicatesModal');
    const rows = [...document.querySelectorAll('#mergeDuplicatesBody tr')]
      .map(tr => [...tr.cells].slice(1).map(td => td.textContent.replace(/\s+/g, ' ').trim()));
    expect(rows).toEqual([
      ['Bolt M6 500 Pcs on hand', 'Bolt M6x2 300 Pcs on hand', 'No size'],
      ['Chain Cov Not on the Stock page', 'Chain Cover 60 Pcs on hand', '24"'],
      ['Hub 7 Pcs on hand', 'Hub 100 Pcs on hand', 'L']
    ]);
    expect(App.Utils.confirmAction).not.toHaveBeenCalled();
    expect(Api.mutate).not.toHaveBeenCalled();
  });

  test('a look-alike comes unticked; the same name and size comes ticked', async () => {
    await App.Item.mergeDuplicates();

    expect(boxes().map(box => box.checked)).toEqual([false, false, true]);
    expect(button().textContent).toBe('Merge 1 Pair');
    tick(2);
    expect(button().disabled).toBe(true);
    tick(0);
    tick(1);
    expect(button().disabled).toBe(false);
    expect(button().textContent).toBe('Merge 2 Pairs');
  });

  test('only the ticked pair is named, asked about and merged', async () => {
    await App.Item.mergeDuplicates();
    tick(2);
    tick(1);

    App.Item.mergeTickedDuplicates();
    await answer;

    const [question] = App.Utils.confirmAction.mock.calls[0];
    expect(question).toContain('"Chain Cov" goes into "Chain Cover" (24")');
    expect(question).not.toContain('Bolt');
    expect(Api.mutate.mock.calls).toEqual([['runScheduledItemCleanup', [sent(PAIRS[1])]]]);
    expect(safeModalHide).toHaveBeenCalledWith('mergeDuplicatesModal');
    expect(App.Item.loadData).toHaveBeenCalled();
  });

  test('a refused merge says why and leaves the list open', async () => {
    Api.mutate = jest.fn(async () => ({ success: false, message: 'Open Merge Duplicates again.' }));
    await App.Item.mergeDuplicates();

    App.Item.mergeTickedDuplicates();
    await answer;

    expect(App.Utils.showToast).toHaveBeenCalledWith('Open Merge Duplicates again.', true);
    expect(safeModalHide).not.toHaveBeenCalled();
    expect(button().disabled).toBe(false);
  });

  test('with nothing to list it says so', async () => {
    Api.call = jest.fn(async () => ({ success: true, data: [], message: 'No duplicates found.' }));

    await App.Item.mergeDuplicates();

    expect(App.Utils.showToast).toHaveBeenCalledWith('No duplicates found.');
    expect(safeModalShow).not.toHaveBeenCalled();
  });
});
