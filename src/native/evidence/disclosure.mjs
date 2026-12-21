// An in-file disclosure identifies proposed source, not a run, a trusted
// measurement or a reason to drop a finding. Never execute the quoted module.
import path from 'node:path';
import { createRequire } from 'node:module';
import { isTestPath } from '../../domain/suspicion-map.mjs';
import { JS_EXTENSIONS, parseJavaScript } from '../scan/js-parse.mjs';
import { parseRecordSections } from './manifest.mjs';

const marker = 'Measured test source snapshot (following code change)';
const rowsBelow = /^: the rows below measure (\S+) as it lands in the next code commit\.$/u;
const nextCommit = /reproduced here; (?:they land|those files land|it lands) in the immediately following code commit(?: together with [\w./-]+)?\.(?: |$)/u;
const nonempty = value => typeof value === 'string' && value.trim() !== '';
const object = value => value && typeof value === 'object' && !Array.isArray(value);

// JSON.parse alone silently keeps the last of two conflicting values. The
// parser preserves even duplicate keys whose spellings differ by an escape.
function uniqueKeys(node) {
  if (node.type === 'ArrayExpression') return node.elements.every(uniqueKeys);
  if (node.type !== 'ObjectExpression') return true;
  const keys = new Set(node.properties.map(property => property.key.value));
  return keys.size === node.properties.length && node.properties.every(property => uniqueKeys(property.value));
}

function validPath(file) {
  return file.split('/').every(part => /^[\p{L}\p{N}_@-][\p{L}\p{N}_.@-]*$/u.test(part) && !part.endsWith('.'))
    && isTestPath(file) && JS_EXTENSIONS.has(path.extname(file));
}

// The earlier single-file format has no quoted path heading. Bind its
// literal path to Covers, and never read JSON inside the fence as a row.
function fencedFile(lines, index, section, file) {
  if (!validPath(file) || !section.covers.includes(file) || lines[index + 1] !== '```js') return null;
  const end = lines.indexOf('```', index + 2);
  if (end < 0 || end >= section.endLine) return null;
  const body = lines.slice(index + 2, end);
  const fences = lines.slice(section.startLine - 1, section.endLine).filter(line => /^\s*(?:```|~~~)/u.test(line));
  if (!body.some(nonempty) || fences.length !== 2) return null;
  return { files: [{ path: file, source: body.join('\n') + '\n', rows: [] }], firstRow: end + 1 };
}

function quotedFiles(lines, start, end, issues) {
  const files = new Map();
  for (let i = start; i < end;) {
    if (!lines[i].trim()) { i++; continue; }
    if (!lines[i].startsWith('> ')) break;
    const line = i + 1;
    const file = lines[i++].slice(2);
    const body = [];
    while (i < end && (lines[i] === '>' || lines[i].startsWith('> '))) body.push(lines[i++].slice(2));
    if (!validPath(file) || !body.some(nonempty) || files.has(file)) {
      issues.push(`line ${line}: invalid or repeated disclosed test path`);
      return [];
    }
    const source = body.join('\n');
    files.set(file, { path: file, source: source.endsWith('\n') ? source : source + '\n', rows: [] });
  }
  if (!files.size) issues.push(`line ${start}: missing quoted test source`);
  return [...files.values()];
}

// Only direct registrations, optionally under a direct describe. A string
// mentioning a test, a skipped callback or a helper declaration is not one.
function definitions(file, parser) {
  const ast = parseJavaScript({ parser, source: file.source, plugins: JS_EXTENSIONS.get(path.extname(file.path)) });
  if (!ast) return null;
  const imports = ast.program.body.filter(node => node.type === 'ImportDeclaration' && node.importKind !== 'type');
  const registered = new Set();
  let strict = false;
  for (const node of imports) {
    for (const spec of node.specifiers) {
      if (spec.importKind === 'type') continue;
      if (node.source.value === 'node:test' && (spec.imported?.name === spec.local.name
        || (spec.type === 'ImportDefaultSpecifier' && spec.local.name === 'test'))) registered.add(spec.local.name);
      if (node.source.value === 'node:assert/strict' && spec.local.name === 'assert'
        && ['ImportDefaultSpecifier', 'ImportNamespaceSpecifier'].includes(spec.type)) strict = true;
    }
  }
  const tests = [];
  function visit(body, trusted) {
    const plain = trusted && body.every(node => {
      if (node.type === 'ImportDeclaration') return true;
      if (node.type === 'VariableDeclaration') return node.kind === 'const' && node.declarations.every(({ id, init }) =>
        id.type === 'Identifier' && !['assert', 'test', 'it', 'describe'].includes(id.name)
        && ['StringLiteral', 'BooleanLiteral', 'NumericLiteral'].includes(init?.type));
      return node.type === 'ExpressionStatement' && node.expression.type === 'CallExpression'
        && registered.has(node.expression.callee.name);
    });
    for (const { expression: call } of body) {
      if (call?.type !== 'CallExpression' || call.callee.type !== 'Identifier' || call.arguments.length !== 2) continue;
      const [name, callback] = call.arguments;
      if (name.type !== 'StringLiteral' || !['ArrowFunctionExpression', 'FunctionExpression'].includes(callback.type)
        || callback.generator) continue;
      const method = call.callee.name;
      const bound = plain && registered.has(method) && !callback.params.length && !callback.id;
      const block = callback.body.type === 'BlockStatement';
      if (method === 'describe' && block) visit(callback.body.body, bound);
      if (method !== 'it' && method !== 'test') continue;
      if (block) tests.push({ file, name: name.value, body: callback.body.body, bound });
      else if (callback.body.type === 'CallExpression' && callback.body.callee.object?.name === 'assert') {
        tests.push({ file, name: name.value, body: [{ expression: callback.body }], bound });
      }
    }
  }
  visit(ast.program.body, strict);
  return tests;
}

// Deliberately narrower than an assertion-site citation. Exact member path,
// primitive literal, one unconditional comparison, no inference from prose.
function verifies(test, row, field, expected) {
  if (!test.bound) return false;
  const matches = [];
  for (const statement of test.body) {
    if (statement.type === 'VariableDeclaration' && statement.kind === 'const'
      && statement.declarations.every(({ id }) => id.type === 'Identifier' && id.name !== 'assert')) continue;
    const call = statement.expression;
    if (call?.type !== 'CallExpression' || call.callee.type !== 'MemberExpression' || call.callee.computed
      || call.callee.object.name !== 'assert' || !['equal', 'strictEqual'].includes(call.callee.property.name)) return false;
    const [actual, value, message] = call.arguments;
    if (actual?.type !== 'MemberExpression' || actual.computed || actual.object.type !== 'Identifier'
      || `${actual.object.name}.${actual.property.name}` !== field) continue;
    matches.push(['StringLiteral', 'BooleanLiteral', 'NumericLiteral'].includes(value?.type) && Object.is(value.value, expected)
      && (call.arguments.length === 2 ? row.scenario === test.name
        : call.arguments.length === 3 && message.type === 'StringLiteral' && message.value === row.scenario));
  }
  return matches.length === 1 && matches[0];
}

export function inspectDisclosure(records) {
  const snapshots = [], issues = [];
  if (typeof records !== 'string' || !records.includes(marker)) return { snapshots, issues };
  let parser;
  try { parser = createRequire(import.meta.url)('@babel/parser'); }
  catch { return { snapshots, issues: ['disclosure parser unavailable'] }; }
  const lines = records.split(/\r?\n/u);
  for (const section of parseRecordSections(records)) {
    const positions = [];
    for (let i = section.startLine - 1; i < section.endLine; i++) if (lines[i].startsWith(marker)) positions.push(i);
    if (!positions.length) continue;
    const [index] = positions;
    const tail = lines[index].slice(marker.length);
    const fenced = rowsBelow.exec(tail);
    const block = fenced ? fencedFile(lines, index, section, fenced[1]) : null;
    if (positions.length !== 1 || (!block && !(tail.startsWith('.') && nextCommit.test(tail)))
      || (section.behavior && section.behavior !== 'internal-test')) {
      issues.push(`line ${index + 1}: ambiguous or incompatible disclosure`);
      continue;
    }
    const files = block?.files ?? quotedFiles(lines, index + 1, section.endLine, issues);
    const definitionsByFile = files.map(file => definitions(file, parser));
    if (definitionsByFile.includes(null)) { issues.push(`line ${index + 1}: unreadable test source`); continue; }
    const tests = definitionsByFile.flat();
    const pending = new Map();
    // A later evidence-only correction can append rows after the quoted source.
    for (let i = block?.firstRow ?? section.startLine - 1; i < section.endLine; i++) {
      const text = lines[i].trim().replace(/^[-*]\s+/u, '');
      if (!text.startsWith('{')) continue;
      let row;
      try {
        row = JSON.parse(text);
        if (!uniqueKeys(parser.parseExpression(text))) throw new Error('duplicate key');
      } catch { issues.push(`line ${i + 1}: invalid or ambiguous observation`); continue; }
      if (!nonempty(row.test_name) || !nonempty(row.scenario) || !nonempty(row.unit) || !object(row.assertions)
        || row.provider != null || [row.behavior, row.behavior_kind].some(value => value != null && value !== 'internal-test')) continue;
      const owners = tests.filter(test => test.name === row.test_name);
      if (!owners.length) continue;
      const [test] = owners;
      if (owners.length !== 1 || [section.test_path, row.test_path].some(value => value != null && value !== test.file.path)) {
        issues.push(`line ${i + 1}: ambiguous test or mismatched path`);
        continue;
      }
      for (const [field, expected] of Object.entries(row.assertions)) {
        if (!nonempty(field)) continue;
        const key = JSON.stringify([row.test_name, row.scenario, field]);
        if (pending.has(key)) {
          pending.set(key, null);
          issues.push(`line ${i + 1}: repeated observation`);
        } else pending.set(key, row.outcome === 'PASS' ? { file: test.file, observation: {
          line: i + 1, scenario: row.scenario, field, expected, verified: verifies(test, row, field, expected),
        } } : null);
      }
    }
    for (const entry of pending.values()) if (entry) entry.file.rows.push(entry.observation);
    snapshots.push(...files.filter(file => file.rows.length));
  }
  return { snapshots, issues };
}
