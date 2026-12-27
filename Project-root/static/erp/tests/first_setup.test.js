/** @jest-environment jsdom */
'use strict';
// The setup page of a new installation: templates/setup.html and the last block
// of static/js/auth.js. The server's half is tests/auth/test_first_setup.py.

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..', '..');
const template = fs.readFileSync(path.join(ROOT, 'templates', 'setup.html'), 'utf8');
const script = fs.readFileSync(path.join(ROOT, 'static', 'js', 'auth.js'), 'utf8');
const FIELDS = ['name', 'legal_name', 'address', 'phone', 'email', 'gstin'];

const $ = id => document.getElementById(id);
const settle = () => new Promise(resolve => setTimeout(resolve));

function open(hash = '') {
  const inputs = FIELDS.map(name => `<input id="company-${name}" data-company="${name}">`).join('');
  document.body.innerHTML = template
    .slice(template.indexOf('<main'), template.indexOf('</main>'))
    .replace(/{% for name, label[\s\S]*?{% endfor %}/, inputs);
  location.hash = hash;
  new Function(script)();
}

function type(id, value) {
  $(id).value = value;
  $(id).dispatchEvent(new Event('input', { bubbles: true }));
}

async function submit() {
  $('setup-form').dispatchEvent(new Event('submit', { cancelable: true }));
  await settle();
}

const step = () => [...document.querySelectorAll('[data-step]')].find(part => !part.hidden).dataset.step;
const answer = (status, body) => {
  global.fetch = jest.fn().mockResolvedValue({ ok: status < 300, status, json: async () => body });
};

function fillIn() {
  type('company-name', 'Falcon Cycles');
  type('name', 'Asha');
  type('email', 'asha@example.com');
  type('password', 'Strong#Pass1');
  type('confirm_password', 'Strong#Pass1');
}

describe('the setup page', () => {
  test('goes from the company to the account and back, sending nothing', async () => {
    answer(201, {});
    open();
    expect(step()).toBe('1');
    expect($('name').matches(':disabled')).toBe(true); // not checked by the browser yet
    await submit();
    expect(step()).toBe('2');
    $('setup-back').click();
    expect(step()).toBe('1');
    expect(fetch).not.toHaveBeenCalled();
  });

  test('takes the code from the link, and asks for it without one', () => {
    open('#code=AAAA-BBBB-CCCC');
    expect($('setup-code').value).toBe('AAAA-BBBB-CCCC');
    expect($('setup-code-group').hidden).toBe(true);
    open();
    expect($('setup-code-group').hidden).toBe(false);
  });

  test('shows how documents will be headed, as text', () => {
    open();
    expect($('setup-preview-name').textContent).toBe('Your company');
    type('company-name', '<b>Falcon</b>');
    type('company-phone', '90000');
    type('company-gstin', '27abcde1234f1z5');
    expect($('setup-preview-name').textContent).toBe('<b>Falcon</b>');
    expect($('setup-preview-name').children).toHaveLength(0);
    expect($('setup-preview-contacts').textContent).toBe('Ph : 90000   GSTIN : 27ABCDE1234F1Z5');
  });

  test('sends both steps together', async () => {
    answer(500, { error: 'Try again.' });
    open('#code=AAAA-BBBB-CCCC');
    fillIn();
    await submit();
    await submit();
    const [address, request] = fetch.mock.calls[0];
    expect(address).toBe('/auth/api/setup');
    expect(JSON.parse(request.body)).toEqual({
      code: 'AAAA-BBBB-CCCC',
      company: { name: 'Falcon Cycles', legal_name: '', address: '', phone: '', email: '', gstin: '' },
      logo: '',
      name: 'Asha',
      email: 'asha@example.com',
      password: 'Strong#Pass1',
      confirm_password: 'Strong#Pass1',
    });
    expect($('setup-error').textContent).toBe('Try again.');
    expect(step()).toBe('2');
  });

  test('goes back to the step with the mistake, and shows a refused code', async () => {
    answer(403, { error: 'That is not the setup code.', step: 1 });
    open('#code=OLD');
    fillIn();
    await submit();
    await submit();
    expect(step()).toBe('1');
    expect($('setup-code-group').hidden).toBe(false);
    expect($('setup-error').textContent).toBe('That is not the setup code.');
  });

  test('two different passwords are not sent', async () => {
    answer(201, {});
    open();
    fillIn();
    type('confirm_password', 'Other#Pass1');
    await submit();
    await submit();
    expect($('setup-error').textContent).toBe('Passwords do not match.');
    expect(fetch).not.toHaveBeenCalled();
  });
});
