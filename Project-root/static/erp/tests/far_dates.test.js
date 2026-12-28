/**
 * A return, a wastage note or an issue with a date far from today is asked
 * about before it is saved.
 *
 * An issue made on 28/12/2026 was stored as 26/02/2026: the date box moves on
 * by itself, so "26" and a "2" is already February. Older than every count
 * since, it took nothing off the stock.
 *
 * The real page, opened and submitted; only the server's answers are replaced.
 */

'use strict';

const { FORMS, mountDesktop, resetDesktop, submit, sentBy } = require('./helpers/desktop_forms');

const DATE = { return: 'returnDate', wastage: 'date', issue: 'date' };
const forms = FORMS.filter(([name]) => DATE[name]);

const iso = daysAgo => {
  const day = new Date(`${todayIso()}T00:00:00Z`);
  day.setUTCDate(day.getUTCDate() - daysAgo);
  return day.toISOString().slice(0, 10);
};
const shown = day => day.split('-').reverse().join('/');

beforeAll(() => mountDesktop());

describe.each(forms)('%s', (name, list, record, openEdit, openNew, formId, method) => {
  let asked;
  let answer;

  beforeEach(() => {
    resetDesktop({ success: false, message: 'Not today' });
    asked = [];
    answer = true;
    App.Utils.confirmAction = (message, proceed) => {
      asked.push(message);
      if (answer) proceed();
    };
  });

  const type = day => { document.querySelector(`#${formId} [name="${DATE[name]}"]`).value = day; };
  const aboutDate = () => asked.filter(message => message.includes('Save it with this date?'));

  async function fillNew(day) {
    await openNew(App);
    const row = document.querySelector(`#${formId} tbody tr`);
    const set = (part, value) => {
      const box = row.querySelector(`[class*="-item-${part}"]`);
      if (box) box.value = value;
    };
    set('name', 'Rim');
    set('size', '26');
    set('qty', '2');
    set('reason', 'Bent');
    type(day);
  }

  test('a date months back is asked about, and saved once confirmed', async () => {
    await fillNew(iso(305));
    await submit(formId);

    expect(aboutDate()).toHaveLength(1);
    expect(aboutDate()[0]).toContain(`The ${name} date is ${shown(iso(305))}, 305 days ago.`);
    expect(sentBy(method)[DATE[name]]).toBe(iso(305));
  });

  test('nothing is saved without the answer', async () => {
    answer = false;
    await fillNew(iso(305));
    await submit(formId);

    expect(aboutDate()).toHaveLength(1);
    expect(sentBy(method)).toBeUndefined();
  });

  test('a date still to come is asked about', async () => {
    await fillNew(iso(-1));
    await submit(formId);

    expect(aboutDate()[0]).toContain(`${shown(iso(-1))}, 1 day from now.`);
  });

  test.each([0, 1, 31])('%i days back is nothing to ask about', async days => {
    await fillNew(iso(days));
    await submit(formId);

    expect(aboutDate()).toHaveLength(0);
    expect(sentBy(method)[DATE[name]]).toBe(iso(days));
  });

  test('an old record keeps its date without a question, and is asked for another', async () => {
    const old = { ...record, [DATE[name]]: shown(iso(200)), [`${DATE[name]}Raw`]: iso(200) };
    App.State[list] = [old];
    await openEdit(App);
    await submit(formId);
    expect(aboutDate()).toHaveLength(0);
    expect(sentBy(method)[DATE[name]]).toBe(iso(200));

    type(iso(305));
    await submit(formId);
    expect(aboutDate()).toHaveLength(1);
  });
});
