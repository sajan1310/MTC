/**
 * What a form could not show, it does not clear.
 *
 * A form stores what its boxes hold. A box whose list did not load, or no
 * longer has the saved entry on it, holds nothing: so opening a record and
 * pressing Update, with nothing changed, used to take the client off a
 * dispatch, the type, the differentiator and the color links off a process,
 * and the extra charge off a lot -- 2.25 a piece off the contractor's pay.
 * The other way round, a contractor box left empty held the first contractor
 * in the list, who was then saved as the transporter of a dispatch or as the
 * payee of a cost.
 */

'use strict';

const { FORMS, mountDesktop, resetDesktop, flush, submit, sentBy, field } = require('./helpers/desktop_forms');

// See record_versions.test.js.
jest.setTimeout(30000);

let show;
let hide;

beforeAll(mountDesktop);
beforeEach(() => {
  ({ show, hide } = resetDesktop({ success: true, message: 'Saved.', data: {} }));
  App.State.globalContractors = [{ contractorName: 'Anil' }, { contractorName: 'Ravi' }];
  App.State.globalProcessTypes = [];
});

const FORM = Object.fromEntries(FORMS.map(f => [f[0], f]));
const REFUSED = { success: false, data: null, message: 'Something went wrong on our end.' };
const box = id => document.getElementById(id);
const lastToast = () => App.Utils.showToast.mock.calls.slice(-1)[0];

// Answers some reads in the test's own way and the rest as before.
function answer(reads) {
  const others = Api.call;
  Api.call = jest.fn(async (method, ...args) => {
    if (!(method in reads)) return others(method, ...args);
    return typeof reads[method] === 'function' ? reads[method](...args) : reads[method];
  });
}
const dropped = () => { throw new Error('Failed to fetch'); };
const FAILURES = [['the connection drops', dropped], ['the server answers with an error', () => REFUSED]];

// Opens the record in its form and saves it untouched; the form data sent.
async function resave(name, changes = {}) {
  const [, list, record, open, , formId, method] = FORM[name];
  App.State[list] = [{ ...record, ...changes }];
  await open(App);
  await flush();
  await submit(formId);
  return sentBy(method);
}

describe('a saved value that is not on its list', () => {
  test('the client of a dispatch, who may never have been on the list', async () => {
    App.State.globalClients = [];
    expect(await resave('dispatch', { clientName: 'walk-in buyer' })).toMatchObject({ clientName: 'walk-in buyer' });
  });

  test('the client of a PI', async () => {
    App.State.globalClients = [];
    expect(await resave('order', { clientName: 'Rita' })).toMatchObject({ clientName: 'Rita' });
  });

  test('the type of a process, also when the list arrives after the form opened', async () => {
    const [, list, record, open, create] = FORM.process;
    App.State[list] = [{ ...record, processType: 'Painting' }];
    await open(App);
    App.State.globalProcessTypes = [{ name: 'Cutting' }];
    App.ProcessType.populateSelect();
    await submit('processForm');
    expect(sentBy('saveProcess')).toMatchObject({ processType: 'Painting' });

    // Nothing of it is left for the next process.
    await create(App);
    expect([...box('processFormProcessType').options].map(o => o.value)).toEqual(['', 'Cutting']);
    expect(box('processFormProcessType').value).toBe('');
  });

  test('is found on the list whatever its case, and not added twice', () => {
    const select = document.createElement('select');
    select.innerHTML = '<option value=""></option><option value="Rita">Rita</option>';
    App.Utils.setSavedChoice(select, ' rita ');
    expect(select.value).toBe('Rita');
    App.Utils.setSavedChoice(select, '');
    expect(select.value).toBe('');
    expect(select.options).toHaveLength(2);
  });
});

describe('a contractor box nobody filled in', () => {
  test('stays empty on a new dispatch and on one saved without a transporter', async () => {
    await App.Dispatch.openCreateDispatchModal('');
    expect(box('dispatchLogisticsContractor').value).toBe('');
    expect(await resave('dispatch')).toMatchObject({ logisticsContractor: '' });
  });

  test('stays empty on a recipe cost saved without one', async () => {
    const sent = await resave('BOM', { additionalCosts: [{ description: 'Packing', rate: 7.5, processName: '', contractorName: '' }] });
    expect(JSON.parse(sent.additionalCosts)).toEqual([expect.objectContaining({ description: 'Packing', contractorName: '' })]);
  });

  test('is still to be chosen on a new lot, a new rate and a work order', async () => {
    await App.Production.resetCreateForm();
    expect(box('productionAssignedTo').value).toBe('');
    App.Process.addContractorRateRow();
    expect(document.querySelector('.proc-rate-contractor-select').value).toBe('');
    App.Production._initWorkOrderContractorSelect2();
    expect(box('workOrderContractor').value).toBe('');
  });

  test('keeps the one that was saved', async () => {
    expect(await resave('dispatch', { logisticsContractor: 'Ravi' })).toMatchObject({ logisticsContractor: 'Ravi' });
    expect(await resave('lot', { assignedTo: 'Ravi' })).toMatchObject({ assignedTo: 'Ravi' });
  });
});

describe('a process', () => {
  test.each(FAILURES)('keeps its Primary Axis and Dispatch Differentiator when its axes do not load: %s', async (why, fail) => {
    answer({ previewProcessColorAxes: fail });
    expect(await resave('process', { primaryColorAxis: 'Painted Frame', dispatchDifferentiator: 'Mudguard' }))
      .toMatchObject({ primaryColorAxis: 'Painted Frame', dispatchDifferentiator: 'Mudguard' });
  });

  describe('linked to another by color', () => {
    const link = (myColor, theirColor, extra) => ({
      otherProcessId: 'PRC-2', otherProcessName: 'Rim Fitting', myColor, theirColor, myAxisKey: '', theirAxisKey: '', ...extra
    });
    const sent = (myColor, theirColor, extra) => {
      const { otherProcessName, ...rest } = link(myColor, theirColor, extra);
      return rest;
    };
    const card = () => document.querySelector('.proc-colorlink-card');
    const rows = () => [...card().querySelectorAll('.proc-colorlink-mapping-body tr')]
      .map(tr => [tr.querySelector('.proc-colorlink-my-color').dataset.color, tr.querySelector('.proc-colorlink-their-color').value]);

    // Opens process PRC-1 with these links saved.
    async function openLinked(links, reads) {
      answer({ getProcessColorLinksData: { success: true, data: links }, ...reads });
      const [, list, record, open] = FORM.process;
      App.State[list] = [record, { processId: 'PRC-2', processName: 'Rim Fitting', outputItemName: 'Rim', active: true },
        { processId: 'PRC-3', processName: 'Packing', outputItemName: 'Carton', active: true }];
      await open(App);
      await flush();
    }
    const colors = lists => ({ getProcessColorGroups: id => ({ success: true, data: lists[id] }) });
    async function save() {
      await submit('processForm');
      return JSON.parse(sentBy('saveProcess').colorLinks);
    }

    test.each(FAILURES)('keeps its links when the colors do not load: %s', async (why, fail) => {
      await openLinked([link('Red', 'Black')], { getProcessColorGroups: fail });
      expect(card().textContent).toContain('Failed to load colors');
      expect(await save()).toEqual([sent('Red', 'Black')]);
    });

    test('keeps its links when Save is pressed before the colors are in', async () => {
      await openLinked([link('Red', 'Black')], { getProcessColorGroups: () => new Promise(() => {}) });
      expect(await save()).toEqual([sent('Red', 'Black')]);
    });

    test('keeps every link of a color that has several', async () => {
      // Seen from the rims: red and blue frames both take the black rim.
      await openLinked([link('Black', 'Red'), link('Black', 'Blue')], colors({ 'PRC-1': ['Black', 'White'], 'PRC-2': ['Blue', 'Red'] }));
      expect(rows()).toEqual([['Black', 'Red'], ['Black', 'Blue'], ['White', '']]);
      expect(await save()).toEqual([sent('Black', 'Red'), sent('Black', 'Blue')]);
    });

    test('keeps a link whose color is on neither list any more', async () => {
      await openLinked([link('Red', 'Black'), link('Green', 'Grey')], colors({ 'PRC-1': ['Red'], 'PRC-2': ['Black'] }));
      expect(await save()).toEqual([sent('Red', 'Black'), sent('Green', 'Grey')]);
      expect(rows()).toEqual([['Red', 'Black'], ['Green', 'Grey']]);
    });

    test('keeps the links to a process this page has not heard of yet', async () => {
      await openLinked([link('Red', 'Black', { otherProcessId: 'PRC-9', otherProcessName: 'Decals' })],
        colors({ 'PRC-1': ['Red'], 'PRC-9': ['Black'] }));
      expect(card().querySelector('.proc-colorlink-process-select').selectedOptions[0].textContent).toBe('Decals');
      expect(await save()).toEqual([sent('Red', 'Black', { otherProcessId: 'PRC-9' })]);
    });

    test('drops a link that was unmapped by hand', async () => {
      await openLinked([link('Red', 'Black'), link('Blue', 'White')], colors({ 'PRC-1': ['Red', 'Blue'], 'PRC-2': ['Black', 'White'] }));
      card().querySelector('.proc-colorlink-their-color').value = '';
      expect(await save()).toEqual([sent('Blue', 'White')]);
    });

    test('drops them all once another process is chosen, however late the first one\'s colors come', async () => {
      const waiting = [];
      await openLinked([link('Red', 'Black')], {
        getProcessColorGroups: id => (id === 'PRC-2' ? new Promise(done => waiting.push(done)) : { success: true, data: ['Red', 'Blue'] })
      });
      const select = card().querySelector('.proc-colorlink-process-select');
      select.value = 'PRC-3';
      select.dispatchEvent(new Event('change', { bubbles: true }));
      await flush();
      waiting.forEach(done => done({ success: true, data: ['Black'] }));
      await flush();
      expect(rows()).toEqual([['Red', ''], ['Blue', '']]);
      expect(await save()).toEqual([]);
    });

    describe('between two of its own groups', () => {
      const own = { otherProcessId: 'PRC-1', otherProcessName: 'Fitting', myAxisKey: 'frame', theirAxisKey: 'rim' };
      const AXES = { success: true, data: { axes: [
        { key: 'frame', label: 'Frame', colors: ['Red', 'Blue'] },
        { key: 'rim', label: 'Rim', colors: ['Black', 'White'] },
        { key: 'grip', label: 'Grip', colors: ['Black', 'Grey'] }
      ] } };

      test.each([
        ...FAILURES,
        ['one of the groups is gone', () => ({ success: true, data: { axes: AXES.data.axes.slice(0, 1) } })]
      ])('keeps its links when: %s', async (why, axes) => {
        await openLinked([link('Red', 'Black', own)], { getProcessColorAxes: axes });
        expect(await save()).toEqual([sent('Red', 'Black', own)]);
      });

      test('starts unmapped once another group is chosen', async () => {
        await openLinked([link('Red', 'Black', own)], { getProcessColorAxes: AXES });
        expect(rows()).toEqual([['Red', 'Black'], ['Blue', '']]);
        const axis = card().querySelector('.proc-colorlink-their-axis');
        axis.value = 'grip';
        axis.dispatchEvent(new Event('change'));
        expect(rows()).toEqual([['Red', ''], ['Blue', '']]);
        expect(await save()).toEqual([]);
      });
    });
  });
});

describe('a lot', () => {
  const PAID = { extraChargeType: 'Buffing', extraChargeAmount: 2.25, contractorRate: 9.75 };
  const charge = () => document.querySelector('#productionExtraChargeOptions input:checked');

  test.each([
    ...FAILURES,
    ['the contractor offers nothing any more', () => ({ success: true, data: [] })],
    ['it was renamed since', () => ({ success: true, data: [{ serviceType: 'Buffing & Polish', chargeAmount: 3 }] })]
  ])('keeps its extra charge, and what it was worth, when: %s', async (why, charges) => {
    answer({ getContractorServiceChargesForContractor: charges });
    expect(await resave('lot', PAID)).toMatchObject({ extraChargeType: 'Buffing' });
    expect(charge().dataset.chargeAmount).toBe('2.25');
    expect(box('productionExtraChargeWrapper').style.display).toBe('');
  });

  test('without one shows None, and a new lot has none of the last one\'s', async () => {
    answer({ getContractorServiceChargesForContractor: { success: true, data: [{ serviceType: 'Buffing', chargeAmount: 3 }] } });
    expect(await resave('lot')).toMatchObject({ extraChargeType: '' });
    await resave('lot', PAID);
    expect(charge().value).toBe('Buffing');
    await App.Production.resetCreateForm();
    expect(charge()).toBeNull();
  });

  test('is not given the charges of a contractor who answers late', async () => {
    const waiting = {};
    answer({ getContractorServiceChargesForContractor: name => new Promise(done => { waiting[name] = done; }) });
    const first = App.Production.refreshExtraChargeOptions('Anil');
    const second = App.Production.refreshExtraChargeOptions('Ravi');
    waiting.Ravi({ success: true, data: [{ serviceType: 'Buffing', chargeAmount: 2 }] });
    await second;
    waiting.Anil({ success: true, data: [{ serviceType: 'Washing', chargeAmount: 1 }] });
    await first;
    expect([...document.querySelectorAll('#productionExtraChargeOptions input')].map(r => r.value)).toEqual(['', 'Buffing']);
  });

  // Its colors would come back as ones added by hand, in no group.
  test.each(['getProcessColorGroups', 'getProcessColorAxes'].flatMap(method => FAILURES.map(([why, fail]) => [method, why, fail])))(
    'does not open without its process\'s colors: %s, %s', async (method, why, fail) => {
      answer({ getProcessColorGroups: { success: true, data: ['Red', 'Blue'] }, [method]: fail });
      const [, list, record, open] = FORM.lot;
      App.State[list] = [{ ...record, colorBreakdown: [{ color: 'Red', qty: 5, axisKey: 'frame' }] }];
      await open(App);
      await flush();
      expect(show).not.toHaveBeenCalled();
      expect(hide).toHaveBeenCalledWith('editProductionModal');
      expect(lastToast()[0]).toMatch(/^Could not load this lot: /);
      expect(lastToast()[1]).toBe(true);
    });

  test('being logged says so when the colors do not load, and stops saying it once they do', async () => {
    App.State.globalProcesses = [{ processId: 'PRC-1', processName: 'Fitting', outputItemName: 'Fitted', active: true }];
    answer({ getProcessColorGroups: () => REFUSED });
    await App.Production.handleProcessChange('PRC-1');
    expect(lastToast()[0]).toMatch(/^Could not load this process's colors: .*Choose the process again/);
    App.Utils.showToast.mockClear();
    answer({ getProcessColorGroups: { success: true, data: ['Red'] } });
    await App.Production.handleProcessChange('PRC-1');
    expect(App.Utils.showToast).not.toHaveBeenCalled();
  });
});

describe('the products of a dispatch', () => {
  const ready = (productId, productName) => ({ productId, productName, readyQty: 9 });
  const RED = ready('PRD-1', 'Cycle 24T / Red');
  const BLUE = ready('PRD-1', 'Cycle 24T / Blue');
  const line = (productId, productName) => ({ productId, productName, qty: 2, rate: 4000 });
  const sentLines = async () => {
    await submit('dispatchForm');
    return JSON.parse(sentBy('saveDispatch').lines);
  };
  const open = items => {
    App.State.globalDispatchBills = [{ dispatchNumber: 'DSP-1', clientName: 'Punjab Cycles', logisticsContractor: '', items, version: 'V1' }];
    App.Dispatch.openEditDispatchModal('DSP-1');
  };

  test.each([
    ['is no longer in the Ready list', [ready('PRD-2', 'Cycle 20T')]],
    ['is opened before the Ready list has loaded', []]
  ])('keep their names when one %s', async (why, list) => {
    App.State.globalReadyToDispatch = list;
    const items = [line('PRD-1', 'Cycle 24T'), line('PRD-2', 'Cycle 20T')];
    open(items);
    expect(await sentLines()).toEqual(items);
  });

  test.each([['the first', RED], ['the second', BLUE]])('stay the variant they were: %s of the list', async (which, variant) => {
    App.State.globalReadyToDispatch = [RED, BLUE];
    const items = [line('PRD-1', variant.productName)];
    open(items);
    expect(await sentLines()).toEqual(items);
  });

  test('take the new name of a product renamed since', async () => {
    App.State.globalReadyToDispatch = [ready('PRD-1', 'Cycle 24T Deluxe')];
    open([line('PRD-1', 'Cycle 24T')]);
    expect((await sentLines())[0].productName).toBe('Cycle 24T Deluxe');
  });

  test('stay in the order they were entered in', async () => {
    const row = (lineId, productName) => ({ dispatchNumber: 'DSP-1', clientName: 'Punjab Cycles', lineId, ...line(`PRD-${lineId}`, productName) });
    App.State.globalReadyToDispatch = [];
    App.State.globalDispatch = [row(12, 'Cycle 20T'), row(11, 'Tricycle'), row(9, 'Cycle 24T')]; // the newest first
    App.Dispatch.buildDispatchBills();
    App.Dispatch.openEditDispatchModal('DSP-1');
    expect((await sentLines()).map(l => l.productName)).toEqual(['Cycle 24T', 'Tricycle', 'Cycle 20T']);
  });

  test('a plan card names its product, and no variant it was not planned as', async () => {
    App.State.dispatchPlanDate = '2026-12-01';
    App.State.globalReadyToDispatch = [RED, BLUE];
    App.State.globalDispatchPlans = [{ lineId: 5, planDate: '2026-12-01', clientName: 'Punjab Cycles', productId: 'PRD-1', productName: 'Cycle 24T', qty: 2, rate: 0 }];
    App.DispatchPlan._handleConvertCard('Punjab Cycles');
    const [only] = await sentLines();
    expect([only.productId, only.productName]).toEqual(['PRD-1', 'Cycle 24T']);
  });
});

describe('a new lot whose process is changed', () => {
  const rows = () => document.querySelectorAll('#productionComponentsBody tr').length;

  test.each([
    ['are on their way', () => new Promise(() => {})],
    ['do not load', () => REFUSED]
  ])('holds none of the first one\'s materials while the second one\'s %s', async (why, read) => {
    App.State.globalProcesses = ['PRC-1', 'PRC-2'].map(processId => ({ processId, processName: processId, outputItemName: processId, active: true }));
    await App.Production.handleProcessChange('PRC-1');
    expect(rows()).toBe(1);
    answer({ getProcessColorGroups: read, getProcessComponentsData: read });
    App.Production.handleProcessChange('PRC-2');
    await flush();
    expect(rows()).toBe(0);
  });
});

describe('a text of several lines, typed on the phone', () => {
  const TEXT = 'Shop 4, Main Road\nLudhiana';
  const TEXTS = ['address', 'remarks', 'itemRemarks', 'orderRemarks', 'poRemarks', 'poDescription'];

  test.each(FORMS.map(f => f[0]))('is saved back as it was: %s', async name => {
    const sentBack = await resave(name, Object.fromEntries(TEXTS.map(key => [key, TEXT])));
    const texts = TEXTS.filter(key => key in sentBack);
    expect(texts.length).toBeGreaterThan(0);
    texts.forEach(key => expect([key, sentBack[key].replace(/\r\n/g, '\n')]).toEqual([key, TEXT]));
  });

  test('also on a rate or an extra charge of a contractor', () => {
    const rows = document.createElement('table');
    rows.innerHTML = App.Contractor.renderRateRow({ processType: 'Painting', size: '24', remarks: TEXT })
      + App.Contractor.renderServiceChargeRow({ serviceType: 'Buffing', remarks: TEXT });
    expect(rows.querySelector('.rate-remarks').value).toBe(TEXT);
    expect(rows.querySelector('.charge-remarks').value).toBe(TEXT);
    box('processContractorRatesBody').innerHTML = '';
    App.Process.addContractorRateRow({ contractorName: 'Ravi', remarks: TEXT });
    expect(document.querySelector('.proc-rate-remarks').value).toBe(TEXT);
  });

  test('Enter in a one-line remark still saves, and Shift+Enter does not', async () => {
    await resave('client');
    Api.mutate.mockClear();
    const press = async options => {
      const event = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, ...options });
      box('cFormRemarks').dispatchEvent(event);
      await flush();
      return event.defaultPrevented;
    };
    expect(await press({ shiftKey: true })).toBe(false);
    expect(Api.mutate).not.toHaveBeenCalled();
    expect(await press({})).toBe(true);
    expect(sentBy('saveClient')).toMatchObject({ clientName: 'Rita' });
    expect(field('clientForm', 'originalClientName')).toBe('Rita');
  });
});
