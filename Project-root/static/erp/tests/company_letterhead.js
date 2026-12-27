/**
 * What both pages have loaded before anything prints: whose documents they are
 * (window.COMPANY, written in by the server) and print-templates.js, which
 * puts that at their head. For the suites that load one printing module alone.
 */

'use strict';

const fs = require('node:fs');
const path = require('node:path');

const COMPANY = Object.freeze({
  name: 'Shiv & Sons Cycles',
  legal_name: 'Shiv Trading Co.',
  address: '12, Main Road, Ludhiana',
  phone: '98000-00000',
  email: 'office@example.invalid',
  gstin: '03AAAAA0000A1Z5'
});

const ESCAPED = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

function loadLetterhead() {
  window.COMPANY = { ...COMPANY };
  global.escapeHtml = global.escapeHtml || (value => String(value ?? '').replace(/[&<>"']/g, ch => ESCAPED[ch]));
  const code = fs.readFileSync(path.join(__dirname, '..', 'print-templates.js'), 'utf8');
  // As the pages load it. A `const` would stay inside its script.
  const script = document.createElement('script');
  script.textContent = code.replace(/^const PrintTemplates = /m, 'window.PrintTemplates = ');
  document.head.append(script);
  script.remove();
  return global.PrintTemplates;
}

module.exports = { COMPANY, loadLetterhead };
