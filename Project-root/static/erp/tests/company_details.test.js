/**
 * The company's name, address, contacts and GSTIN head every printed document
 * and come from its settings (window.COMPANY). They used to be written out in
 * nineteen places, so a second company could not have used the app.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { COMPANY, loadLetterhead } = require('./company_letterhead');

const ERP = path.join(__dirname, '..');
const TEMPLATES = path.join(ERP, '..', '..', 'templates');

describe('the head of a document', () => {
  let templates;
  beforeEach(() => { templates = loadLetterhead(); });

  const text = html => {
    const el = document.createElement('div');
    el.innerHTML = html;
    return el.textContent.replace(/\s+/g, ' ');
  };

  test('says who, where and how to reach them', () => {
    expect(templates.companyName()).toBe('Shiv &amp; Sons Cycles');
    expect(text(templates.companyAddress())).toBe(COMPANY.address);
    expect(text(templates.companyContacts()))
      .toBe('Ph : 98000-00000 | E-mail : office@example.invalid GSTIN : 03AAAAA0000A1Z5');
  });

  test.each([
    [{ email: '', gstin: '' }, 'Ph : 98000-00000'],
    [{ phone: '', gstin: '' }, 'E-mail : office@example.invalid'],
    [{ phone: '', email: '' }, 'GSTIN : 03AAAAA0000A1Z5'],
    [{ phone: '', email: '', gstin: '' }, '']
  ])('leaves out what the company does not have (%j)', (without, expected) => {
    Object.assign(window.COMPANY, without);
    expect(text(templates.companyContacts())).toBe(expected);
  });

  test('is empty, not broken, before the details are filled in', () => {
    delete window.COMPANY;
    expect([templates.companyName(), templates.companyAddress(), templates.companyContacts()])
      .toEqual(['', '', '']);
  });

  test('cannot carry markup from the settings into a page', () => {
    window.COMPANY.address = '<img src=x onerror=alert(1)>';
    document.body.innerHTML = '<div class="print-company-address"></div><div class="print-company-contacts"></div>';
    templates.fillCompany();
    expect(document.querySelector('img')).toBeNull();
    expect(document.querySelector('.print-company-address').textContent).toBe(window.COMPANY.address);
    expect(document.querySelector('.print-company-contacts').textContent).toContain('GSTIN : 03AAAAA0000A1Z5');
  });
});

test('every printed container leaves its head to the settings', () => {
  const html = fs.readFileSync(path.join(TEMPLATES, 'erp', 'partials', 'print.html'), 'utf8');
  document.body.innerHTML = html;
  const heads = [...document.querySelectorAll('.print-brand-text, .print-company-address, .print-company-contacts')];
  expect(heads.length).toBeGreaterThan(20);
  expect(heads.filter(el => el.textContent.trim())).toEqual([]);
});

test('no company is written into the code', () => {
  const walk = dir => fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return ['tests', 'min', 'vendor'].includes(entry.name) ? [] : walk(full);
    return /\.(js|html|json)$/.test(entry.name) ? [full] : [];
  });
  // The keys under which browsers already hold people's settings keep their name.
  // A comment may speak of "Maharaja SEAT", an item.
  const code = file => fs.readFileSync(file, 'utf8').replace(/^\s*\/\/.*$/gm, '').replace(/maharaja-erp-/g, '');
  const named = [...walk(ERP), ...walk(TEMPLATES)].filter(file => /maharaja|03AFIPS|86996/i.test(code(file)));
  expect(named.map(file => path.relative(ERP, file))).toEqual([]);
});

describe('App.Company', () => {
  // core.js runs a whole page as it loads; only this object is wanted.
  const source = fs.readFileSync(path.join(ERP, 'core.js'), 'utf8');
  const block = source.slice(source.indexOf('  Company: {'), source.indexOf('  // targetTab is the tab about to be shown'));
  const FIELDS = Object.keys(COMPANY);
  let Company;
  let toast;

  beforeEach(() => {
    document.body.innerHTML = `<form id="companyForm">${FIELDS.map(name => `<input name="${name}">`).join('')}
      <button type="submit">Save</button></form>`;
    toast = jest.fn();
    global.App = { Utils: { showToast: toast } };
    global.safeModalShow = jest.fn();
    global.Api = { call: jest.fn(), mutate: jest.fn() };
    // eslint-disable-next-line no-eval
    Company = eval(`({${block}})`).Company;
  });

  const submit = () => Company.save({ preventDefault() {}, target: document.getElementById('companyForm') });

  test('opens with what is saved now', async () => {
    Api.call.mockResolvedValue({ success: true, data: { ...COMPANY } });
    await Company.openModal();
    expect(document.querySelector('[name="name"]').value).toBe(COMPANY.name);
    expect(document.querySelector('[name="gstin"]').value).toBe(COMPANY.gstin);
    expect(safeModalShow).toHaveBeenCalledWith('companyModal');
  });

  test('does not open an empty form over details it could not read', async () => {
    Api.call.mockRejectedValue(new Error('Offline'));
    await Company.openModal();
    expect(safeModalShow).not.toHaveBeenCalled();
    expect(toast).toHaveBeenCalledWith('Offline', true);
  });

  test('sends every field, and lets a refused save be tried again', async () => {
    document.querySelector('[name="name"]').value = 'New Name';
    Api.mutate.mockResolvedValue({ success: false, message: 'A GSTIN is 15 letters' });
    await submit();
    const [method, details] = Api.mutate.mock.calls[0];
    expect(method).toBe('saveCompany');
    expect(Object.keys(details).sort()).toEqual([...FIELDS].sort());
    expect(details.name).toBe('New Name');
    expect(toast).toHaveBeenCalledWith('A GSTIN is 15 letters', true);
    expect(document.querySelector('button').disabled).toBe(false);
  });
});
