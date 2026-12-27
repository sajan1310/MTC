/**
 * What the server sends in place of our scripts is the same program.
 *
 * app/erp/minified.py takes the comments and indentation out with a small
 * reader of its own, which has to know a string, a template and a regular
 * expression when it meets one. Here every file is parsed before and after, by
 * the parsers ESLint and stylelint use, and the two have to match.
 */

'use strict';

const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const espree = require('espree');
const postcss = require('postcss');

const ROOT = path.join(__dirname, '..', '..', '..');
const SOURCES = path.join(ROOT, 'static', 'erp');
const PYTHON = process.env.PYTHON || (process.platform === 'win32' ? 'python' : 'python3');

const names = fs.readdirSync(SOURCES)
  .filter(name => /\.(js|css)$/.test(name) && !/(^|-)sw\.js$/.test(name));

let made;

beforeAll(() => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'mtc-min-'));
  fs.mkdirSync(path.join(folder, 'erp'));
  names.forEach(name => fs.copyFileSync(path.join(SOURCES, name), path.join(folder, 'erp', name)));
  execFileSync(PYTHON, ['-c',
    'import sys; sys.path.insert(0, sys.argv[1]); import minified; minified.build(sys.argv[2])',
    path.join(ROOT, 'app', 'erp'), folder]);
  made = path.join(folder, 'erp', 'min');
});

afterAll(() => fs.rmSync(path.dirname(path.dirname(made)), { recursive: true, force: true }));

const WHERE = new Set(['start', 'end', 'loc', 'range', 'raw']);
const program = text => JSON.stringify(
  espree.parse(text, { ecmaVersion: 'latest', sourceType: 'script' }),
  (key, value) => {
    if (WHERE.has(key)) return undefined;
    return value instanceof RegExp || typeof value === 'bigint' ? String(value) : value;
  }
);

const plain = text => text && text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\s+/g, ' ').trim();
const rules = node => ({
  type: node.type, name: node.name, prop: node.prop, important: node.important,
  selector: plain(node.selector), params: plain(node.params), value: plain(node.value),
  nodes: (node.nodes || []).filter(child => child.type !== 'comment').map(rules)
});

test.each(names)('%s', name => {
  const source = fs.readFileSync(path.join(SOURCES, name), 'utf8');
  const copy = fs.readFileSync(path.join(made, name), 'utf8');
  const read = name.endsWith('.js') ? program : text => rules(postcss.parse(text));
  // Not toEqual on the text: its report would be the whole file.
  expect(JSON.stringify(read(copy)) === JSON.stringify(read(source))).toBe(true);
  expect(copy.length).toBeLessThan(source.length);
});

test('the comments are gone', () => {
  const comments = [];
  espree.parse(fs.readFileSync(path.join(made, 'mobile.js'), 'utf8'),
    { ecmaVersion: 'latest', sourceType: 'script', comment: true }).comments
    .forEach(comment => comments.push(comment.value));
  expect(comments).toEqual([]);
});
