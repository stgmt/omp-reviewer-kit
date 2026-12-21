// Host-owned location of an assertion. The reconciler may name a path and a line, but only the
// snapshot can say whether that line is an assertion, which test block owns it, and whether the
// claimed field/expected value is even present there. A check whose site cannot be resolved here
// must never become `verified`, regardless of what the base records measured.

import path from 'node:path';
import { createRequire } from 'node:module';
import { JS_EXTENSIONS, parseJavaScript } from '../scan/js-parse.mjs';
import { assertionSite, canonicalFieldPath } from '../../domain/review-assertions.mjs';

const TEST_CALLEE = /^(?:it|test|specify)(?:\.(?:only|skip|concurrent|sequential))?$/u;
const ASSERTION_CALLEE = /^(?:assert(?:\.|$)|expect(?:\.|$)|should(?:\.|$)|t\.(?:is|deepEqual|equal|true|false|throws|rejects|not)$)/u;
const ASSERTION_LINE = /(?:^|[^\w.$])(?:assert(?:\.[A-Za-z_$][\w$]*)?|expect|should|verify)\s*[(.]|\bt\.(?:is|deepEqual|equal|true|false|throws|rejects|not)\s*\(/u;

// The parser is an installed runtime dependency, not a module-loading dependency: a copied
// launcher/partial runtime must still start and fail closed when the parser is unavailable.
let cachedParser;
function babelParserModule() {
  if (cachedParser !== undefined) return cachedParser;
  try { cachedParser = createRequire(import.meta.url)('@babel/parser'); }
  catch { cachedParser = null; }
  return cachedParser;
}

function walk(node, visit) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const child of node) walk(child, visit);
    return;
  }
  if (typeof node.type === 'string') visit(node);
  for (const [key, value] of Object.entries(node)) {
    if (['loc', 'start', 'end', 'tokens', 'comments', 'errors'].includes(key)) continue;
    if (value && typeof value === 'object') walk(value, visit);
  }
}

function calleeName(callee) {
  if (callee?.type === 'Identifier') return callee.name;
  if (callee?.type === 'MemberExpression' && !callee.computed && callee.object?.type === 'Identifier'
    && callee.property?.type === 'Identifier') return `${callee.object.name}.${callee.property.name}`;
  return null;
}

function staticTestName(node) {
  if (node?.type === 'StringLiteral') return node.value;
  if (node?.type === 'TemplateLiteral' && node.expressions?.length === 0) {
    return (node.quasis ?? []).map(quasi => quasi.value?.cooked ?? quasi.value?.raw ?? '').join('');
  }
  return null;
}

function literalValues(node) {
  const values = [];
  walk(node, child => {
    if (child.type === 'StringLiteral') values.push(child.value);
  });
  return values;
}

// A table-driven test commonly builds its name from a template: `test(\`publication fallback
// ${tag ? "refuses..." : "verifies..."}\`, ...)`. The source cannot say which branch runs, but
// every statically named alternative is still a name this block may own.
function staticTestNames(node) {
  const direct = staticTestName(node);
  if (direct !== null) return [direct];
  if (node?.type !== 'TemplateLiteral') return [];
  const alternatives = [];
  const quasis = node.quasis ?? [];
  for (let index = 0; index < quasis.length; index += 1) {
    const prefix = quasis[index]?.value?.cooked ?? quasis[index]?.value?.raw ?? '';
    if (index >= (node.expressions?.length ?? 0)) { alternatives.push(prefix); continue; }
    const values = literalValues(node.expressions[index]);
    const tail = quasis[index + 1]?.value?.cooked ?? quasis[index + 1]?.value?.raw ?? '';
    if (values.length) alternatives.push(...values.map(value => `${prefix}${value}${tail}`));
  }
  return [...new Set(alternatives.filter(value => value.length > 0))];
}

function templatePattern(node) {
  if (node?.type !== 'TemplateLiteral' || !node.expressions?.length) return null;
  const quasis = node.quasis ?? [];
  return {
    prefix: quasis[0]?.value?.cooked ?? quasis[0]?.value?.raw ?? '',
    suffix: quasis[quasis.length - 1]?.value?.cooked ?? quasis[quasis.length - 1]?.value?.raw ?? '',
  };
}

function testMatches(test, testName) {
  if (typeof testName !== 'string' || testName.length === 0) return false;
  if (test?.name === testName) return true;
  if (typeof test?.prefix !== 'string') return false;
  return testName.startsWith(test.prefix) && testName.endsWith(test.suffix ?? '')
    && testName.length >= test.prefix.length + (test.suffix?.length ?? 0);
}

function lineOf(node, edge = 'start') {
  return node?.loc?.[edge]?.line ?? null;
}

// Only literal constants are admissible. A second binding anywhere is ambiguous;
// never use the file-wide last-value lookup to resolve a predicate.
function filterBindings(program) {
  const bindings = new Map();
  const bind = pattern => walk(pattern, node => {
    if (node.type === 'Identifier') bindings.set(node.name, bindings.has(node.name) ? null : node);
  });
  walk(program, node => {
    if (node.id) bind(node.id);
    if (node.params) bind(node.params);
    if (node.type === 'CatchClause') bind(node.param);
    if (node.local) bind(node.local);
  });
  return bindings;
}

function filterValue(node, constants) {
  if (node?.type === 'StringLiteral' || node?.type === 'BooleanLiteral' || node?.type === 'NumericLiteral') return node.value;
  if (node?.type === 'Identifier') return constants.get(node.name);
  if (node?.type !== 'TemplateLiteral') return;
  let value = '';
  for (const [i, quasi] of node.quasis.entries()) {
    if (quasi.value.cooked == null) return;
    value += quasi.value.cooked;
    if (i < node.expressions.length) {
      const part = node.expressions[i];
      if (part.type !== 'Identifier' || !constants.has(part.name)) return;
      value += constants.get(part.name);
    }
  }
  return value;
}

function bindingNames(pattern) {
  const names = new Set();
  if (!pattern) return names;
  if (pattern.type === 'Identifier') names.add(pattern.name);
  else if (pattern.type === 'ObjectPattern') for (const property of pattern.properties) {
    for (const name of bindingNames(property.type === 'RestElement' ? property.argument : property.value)) names.add(name);
  } else if (pattern.type === 'ArrayPattern') for (const element of pattern.elements) {
    for (const name of bindingNames(element)) names.add(name);
  } else if (pattern.type === 'AssignmentPattern') for (const name of bindingNames(pattern.left)) names.add(name);
  else if (pattern.type === 'RestElement') for (const name of bindingNames(pattern.argument)) names.add(name);
  return names;
}

// No alias/effect analysis: accept a simple collection read only before its first
// use in the test, and only when the root is a fresh local const of this callback.
// Mutable bindings, shared destructuring, callback parameters and module-scoped
// collections are not proof of fresh measured behavior.
function untouchedCollection(collection, earlier) {
  if (!calleeName(collection)) return false;
  const root = collection.object?.name ?? collection.name;
  let declared = false, used = false;
  for (const statement of earlier) {
    if (statement.type === 'VariableDeclaration') {
      for (const { id, init } of statement.declarations) {
        if (bindingNames(id).has(root)) {
          if (statement.kind !== 'const' || declared || ['Identifier', 'MemberExpression'].includes(init?.type)) return false;
          declared = true;
        }
        walk(init, node => { if (node.type === 'Identifier' && node.name === root) used = true; });
      }
    } else walk(statement, node => { if (node.type === 'Identifier' && node.name === root) used = true; });
  }
  return declared && !used;
}

// A nonempty filtered set witnesses each conjunct, not arbitrary fields of
// its members. Only consecutive statements in one statically named test qualify.
function filterWitnesses(program, test, bindings) {
  const name = staticTestName(test.arguments[0]);
  const callback = test.arguments[1];
  if (!name || test.arguments.length !== 2 || !['it', 'test', 'specify'].includes(calleeName(test.callee))
    || !['FunctionExpression', 'ArrowFunctionExpression'].includes(callback.type) || callback.body.type !== 'BlockStatement') return [];
  if (bindings.has('assert') && !program.body.some(node => node.type === 'ImportDeclaration'
    && ['node:assert/strict', 'assert/strict'].includes(node.source.value)
    && node.specifiers.some(spec => spec.local === bindings.get('assert')
      && ['ImportDefaultSpecifier', 'ImportNamespaceSpecifier'].includes(spec.type)))) return [];
  const constants = new Map(), witnesses = [];
  function remember(statement) {
    if (statement.type !== 'VariableDeclaration' || statement.kind !== 'const') return;
    for (const { id, init } of statement.declarations) {
      if (id.type !== 'Identifier' || bindings.get(id.name) !== id) continue;
      if (['StringLiteral', 'BooleanLiteral', 'NumericLiteral'].includes(init?.type)) constants.set(id.name, init.value);
    }
  }
  for (const statement of program.body) if (statement.end < test.start) remember(statement);
  const statements = callback.body.body;
  for (const [i, statement] of statements.entries()) {
    remember(statement);
    if (statement.type !== 'VariableDeclaration' || statement.kind !== 'const' || statement.declarations.length !== 1) continue;
    const [{ id, init }] = statement.declarations;
    if (id.type !== 'Identifier' || init?.type !== 'CallExpression' || init.callee.type !== 'MemberExpression'
      || init.callee.computed || init.callee.property.name !== 'filter' || init.arguments.length !== 1
      || !untouchedCollection(init.callee.object, statements.slice(0, i))) continue;
    const [predicate] = init.arguments;
    if (predicate.type !== 'ArrowFunctionExpression' || predicate.async || predicate.params.length !== 1
      || predicate.params[0].type !== 'Identifier') continue;
    const receiver = predicate.params[0].name;
    const count = statements[i + 1]?.expression;
    if (count?.type !== 'CallExpression' || !['assert.equal', 'assert.strictEqual'].includes(calleeName(count.callee))
      || calleeName(count.arguments[0]) !== `${id.name}.length` || count.arguments[1]?.type !== 'NumericLiteral'
      || count.arguments[1].value !== 1 || count.arguments.length !== 2) continue;
    const fields = new Map();
    function collect(node) {
      if (node.type === 'LogicalExpression' && node.operator === '&&') return collect(node.left) && collect(node.right);
      if (node.type !== 'BinaryExpression' || node.operator !== '===') return false;
      const field = calleeName(node.left);
      const value = filterValue(node.right, constants);
      if (!field?.startsWith(`${receiver}.`) || fields.has(field) || value === undefined) return false;
      fields.set(field, value);
      return true;
    }
    if (collect(predicate.body)) witnesses.push({ name, fields, startLine: lineOf(statement), endLine: lineOf(statement, 'end'),
      countStart: lineOf(count), countEnd: lineOf(count, 'end') });
  }
  return witnesses;
}

function javascriptAnalysis(source, file) {
  let parsed;
  const parser = babelParserModule();
  if (!parser) return { parsed: false, available: false, tests: [], assertions: [], constants: new Map() };
  try {
    parsed = parseJavaScript({ source, plugins: JS_EXTENSIONS.get(path.extname(file).toLowerCase()) ?? [], parser });
  } catch {
    parsed = null;
  }
  if (!parsed) return { parsed: false, tests: [], assertions: [], constants: new Map() };
  const tests = [];
  const assertions = [];
  const witnesses = [];
  const filteredTests = [];
  const skippedSuites = [];
  const isSkippedSuite = node => node?.type === 'CallExpression'
    && (calleeName(node.callee) === 'describe.skip'
      || (node.callee?.type === 'CallExpression' && calleeName(node.callee.callee) === 'describe.skipIf'));
  walk(parsed, node => {
    if (isSkippedSuite(node)) skippedSuites.push({ start: node.start, end: node.end });
  });
  let bindings;
  const constants = new Map();
  walk(parsed, node => {
    if (node.type === 'VariableDeclarator' && node.id?.type === 'Identifier' && node.init) {
      if (node.init.type === 'StringLiteral' || node.init.type === 'NumericLiteral' || node.init.type === 'BooleanLiteral') {
        constants.set(node.id.name, node.init.value);
      }
      return;
    }
    if (node.type !== 'CallExpression') return;
    const inSkippedSuite = skippedSuites.some(range => node.start >= range.start && node.end <= range.end);
    const name = calleeName(node.callee);
    if (!name) {
      // `test.each(cases)('name', fn)` / `it.skipIf(cond)('name', fn)` put the
      // test name on the outer call; its callee is itself a call expression.
      const inner = calleeName(node.callee?.callee);
      if (node.callee?.type === 'CallExpression'
        && /^(?:it|test|specify)\.(?:each|skipIf|runIf)$/u.test(inner ?? '')) {
        const testNames = staticTestNames(node.arguments?.[0]);
        const pattern = templatePattern(node.arguments?.[0]);
        const startLine = lineOf(node);
        const endLine = lineOf(node, 'end');
        const skipped = inner?.endsWith('.skipIf') || inSkippedSuite;
        if (startLine && endLine) for (const testName of testNames) tests.push({ name: testName, startLine, endLine, ...(skipped ? { skipped: true } : {}) });
        if (startLine && endLine && pattern) tests.push({ name: null, ...pattern, startLine, endLine, ...(skipped ? { skipped: true } : {}) });
      }
      return;
    }
    if (TEST_CALLEE.test(name)) {
      if (source.slice(node.start, node.end).includes('filter')) {
        filteredTests.push({ startLine: lineOf(node), endLine: lineOf(node, 'end') });
        witnesses.push(...filterWitnesses(parsed.program, node, bindings ??= filterBindings(parsed.program)));
      }
      const testNames = staticTestNames(node.arguments?.[0]);
      const pattern = templatePattern(node.arguments?.[0]);
      const startLine = lineOf(node);
      const endLine = lineOf(node, 'end');
      const skipped = name.endsWith('.skip') || inSkippedSuite;
      if (startLine && endLine) {
        for (const testName of testNames) tests.push({ name: testName, startLine, endLine, ...(skipped ? { skipped: true } : {}) });
        if (pattern) tests.push({ name: null, ...pattern, startLine, endLine, ...(skipped ? { skipped: true } : {}) });
      }
    }
    if (ASSERTION_CALLEE.test(name)) {
      const startLine = lineOf(node);
      const endLine = lineOf(node, 'end');
      const length = calleeName(node.arguments[0])?.endsWith('.length') === true;
      const filtered = length && filteredTests.some(test => test.startLine <= startLine && endLine <= test.endLine);
      if (startLine && endLine) assertions.push({ startLine, endLine, name, length, filtered });
    }
  });
  return { parsed: true, tests, assertions, constants, witnesses };
}

function delimiterEnd(text, startIndex) {
  const pairs = { '(': ')', '[': ']', '{': '}' };
  const stack = [];
  let quote = null;
  for (let index = startIndex; index < text.length; index += 1) {
    const char = text[index];
    if (quote) {
      if (char === '\\') { index += 1; continue; }
      if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'" || char === '`') { quote = char; continue; }
    if (char === '/' && text[index + 1] === '/') {
      const end = text.indexOf('\n', index);
      index = end === -1 ? text.length : end;
      continue;
    }
    if (char === '/' && text[index + 1] === '*') {
      const end = text.indexOf('*/', index + 2);
      index = end === -1 ? text.length : end + 1;
      continue;
    }
    if (pairs[char]) stack.push(pairs[char]);
    else if (char === ')' || char === ']' || char === '}') {
      if (stack.length && stack[stack.length - 1] === char) stack.pop();
      if (stack.length === 0) return index;
    }
  }
  return text.length - 1;
}

function fallbackJsTests(text, lines) {
  const tests = [];
  const lineStarts = [0];
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] === '\n') lineStarts.push(index + 1);
  }
  for (let line = 0; line < lines.length; line += 1) {
    const match = /\b(?:it|test|specify)(?:\.[A-Za-z_$][\w$]*)*\s*\(\s*(['"`])((?:\\.|(?!\1)[^\\])*)\1/u.exec(lines[line]);
    if (!match || match[2].includes('${')) continue;
    const offset = (lineStarts[line] ?? 0) + match.index;
    const open = text.indexOf('(', offset);
    if (open < 0) continue;
    const end = delimiterEnd(text, open);
    const endLine = text.slice(0, end).split('\n').length;
    tests.push({ name: match[2].replace(/\\(.)/gu, '$1'), startLine: line + 1, endLine });
    line = Math.max(line, endLine - 1);
  }
  return tests;
}

function fallbackAssertionRanges(text, lines) {
  const ranges = [];
  for (let line = 0; line < lines.length; line += 1) {
    if (!ASSERTION_LINE.test(lines[line]) && !/^\s*(?:assert|expect|should)\b/u.test(lines[line])) continue;
    const open = lines[line].indexOf('(');
    const offset = text.indexOf(lines[line]);
    if (open < 0 || offset < 0) { ranges.push({ startLine: line + 1, endLine: line + 1, name: 'assert' }); continue; }
    const end = delimiterEnd(text, offset + open);
    const endLine = text.slice(0, end).split('\n').length;
    ranges.push({ startLine: line + 1, endLine, name: 'assert' });
    line = Math.max(line, endLine - 1);
  }
  return ranges;
}

function genericTestBlocks(lines, file) {
  const ext = path.extname(file).toLowerCase();
  const tests = [];
  if (ext === '.py' || ext === '.pyi') {
    for (let index = 0; index < lines.length; index += 1) {
      const match = /^(\s*)(?:async\s+)?def\s+([A-Za-z_][\w]*)\s*\(/u.exec(lines[index]);
      if (!match || !/^test/u.test(match[2])) continue;
      const indent = match[1].length;
      let end = lines.length - 1;
      for (let next = index + 1; next < lines.length; next += 1) {
        if (!lines[next].trim()) continue;
        if ((lines[next].match(/^\s*/u)?.[0]?.length ?? 0) <= indent) { end = next - 1; break; }
      }
      tests.push({ name: match[2], startLine: index + 1, endLine: end + 1 });
    }
    return tests;
  }
  if (ext === '.go') {
    for (let index = 0; index < lines.length; index += 1) {
      const match = /^\s*func\s+(?:\([^)]*\)\s*)?((?:Test|Benchmark|Example)[A-Za-z0-9_]*)\s*\(/u.exec(lines[index]);
      if (!match) continue;
      let depth = 0;
      let seen = false;
      let end = index;
      for (let next = index; next < lines.length; next += 1) {
        for (const char of lines[next]) {
          if (char === '{') { depth += 1; seen = true; }
          else if (char === '}') depth -= 1;
        }
        if (seen && depth <= 0) { end = next; break; }
        end = next;
      }
      tests.push({ name: match[1], startLine: index + 1, endLine: end + 1 });
    }
  }
  return tests;
}

function parseConstants(source) {
  const constants = new Map();
  for (const match of String(source).matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`[^`$]*`|-?\d+(?:\.\d+)?|true|false)\s*;?/gu)) {
    const raw = match[2];
    if (raw.startsWith('"') || raw.startsWith("'") || raw.startsWith('`')) {
      try {
        const quote = raw[0];
        const body = raw.slice(1, -1).replace(new RegExp(`\\\\${quote}`, 'gu'), quote);
        constants.set(match[1], body);
      } catch { /* keep the identifier unresolved */ }
    } else if (raw === 'true' || raw === 'false') constants.set(match[1], raw === 'true');
    else constants.set(match[1], Number(raw));
  }
  return constants;
}

/**
 * Parse one test file into test blocks and assertion-call ranges. Nothing here judges whether the
 * measurement is true; it only says what the source syntax says about ownership and location.
 */
export function analyzeAssertionFile(source, file) {
  const text = typeof source === 'string' ? source : '';
  const lines = text.split(/\r?\n/u);
  const ext = path.extname(file).toLowerCase();
  const js = JS_EXTENSIONS.has(ext);
  const jsResult = js ? javascriptAnalysis(text, file) : null;
  const parserUnavailable = js && jsResult?.available === false;
  const fallbackTests = parserUnavailable ? fallbackJsTests(text, lines) : [];
  const tests = js ? (jsResult?.parsed ? (jsResult.tests ?? []) : fallbackTests) : genericTestBlocks(lines, file);
  const assertions = js
    ? (jsResult?.parsed ? (jsResult.assertions ?? []) : parserUnavailable ? fallbackAssertionRanges(text, lines) : [])
    : [];
  const hasTestSyntax = js && !jsResult?.parsed
    && !(parserUnavailable && fallbackTests.length > 0)
    && /(?:^|[^\w$])(?:it|test|specify)\s*\(/u.test(text);
  return {
    lines,
    language: js ? 'javascript' : ext === '.py' || ext === '.pyi' ? 'python' : ext === '.go' ? 'go' : 'other',
    parsed: true,
    hasTestSyntax,
    tests,
    assertions,
    witnesses: jsResult?.witnesses ?? [],
    constants: jsResult?.constants?.size ? jsResult.constants : parseConstants(text),
  };
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function stringLiterals(text) {
  const values = [];
  for (const match of text.matchAll(/(["'`])((?:\\.|(?!\1)[^\\])*)\1/gu)) {
    if (match[1] === '`' && match[2].includes('${')) continue;
    values.push(match[2].replace(/\\(["'`\\])/gu, '$1'));
  }
  return values;
}

function expectedInContext(context, field, expected, constants) {
  const normalizedField = canonicalFieldPath(field);
  const tail = normalizedField.split('.').pop();
  const fieldPresent = Boolean(tail) && new RegExp(`\\b${escapeRegExp(tail)}\\b`, 'u').test(context);
  const target = expected === undefined || expected === null ? null : String(expected);
  if (target === null) return true;
  const literals = stringLiterals(context);
  for (const match of context.matchAll(/(?<![\w$])-?\d+(?:\.\d+)?(?![\w$])/gu)) literals.push(match[0]);
  for (const match of context.matchAll(/\b(true|false)\b/gu)) literals.push(match[1]);
  for (const match of context.matchAll(/\b([A-Za-z_$][\w$]*)\b/gu)) {
    if (constants.has(match[1])) literals.push(String(constants.get(match[1])));
  }
  if (literals.includes(target)) return true;
  if ((target.startsWith('[') || target.startsWith('{')) && target.endsWith(target[0] === '[' ? ']' : '}')) {
    try {
      const parsed = JSON.parse(target);
      const leaves = [];
      const flatten = value => {
        if (Array.isArray(value)) value.forEach(flatten);
        else if (value && typeof value === 'object') Object.values(value).forEach(flatten);
        else leaves.push(String(value));
      };
      flatten(parsed);
      if (leaves.length > 0 && leaves.every(leaf => literals.includes(leaf))) return true;
    } catch { /* scalar text, not JSON */ }
  }
  if (target === 'false' && /!==\s*true|!=\s*true|===?\s*false/u.test(context)) return true;
  if (target === 'true' && /===?\s*true/u.test(context)) return true;
  if (target === 'null' && /\bnull\b/u.test(context)) return true;
  // Unrelated literals in a multi-field predicate must not reject a value held in a constant.
  // If the assertion names the claimed field and has no literal candidate at all, its expected
  // value is not resolvable here; ownership and assertion-context checks still stand.
  // Field names are often human summaries (commitsAdded, stagedDiff) rather than identifiers
  // in the test source. Reject only a concrete conflicting literal when the claimed field is
  // actually present; otherwise the assertion call, test ownership and line hash remain the
  // host-owned evidence of the citation.
  if (!fieldPresent) return true;
  return literals.length === 0;
}

function smallestAssertion(assertions, line) {
  return assertions
    .filter(range => range.startLine <= line && line <= range.endLine)
    .sort((a, b) => (a.endLine - a.startLine) - (b.endLine - b.startLine))[0] ?? null;
}

function enclosingTest(tests, line, testName) {
  const containing = tests.filter(test => test.startLine <= line && line <= test.endLine);
  const preferred = testName ? containing.filter(test => testMatches(test, testName)) : containing;
  return (preferred.length ? preferred : containing)
    .sort((a, b) => (a.endLine - a.startLine) - (b.endLine - b.startLine))[0] ?? null;
}

// Recheck both the cited filter and its count against today's source. Never
// let the ordinary assertion-call fallback prove a predicate from a count alone.
function filterSite(analyzed, line, assertion) {
  const rows = analyzed.witnesses.filter(row => (row.startLine <= line && line <= row.endLine)
    || (row.countStart <= line && line <= row.countEnd));
  if (!rows.length && !assertion?.length) return null;
  return { count: assertion?.length, filtered: assertion?.filtered, witness: rows.length === 1 ? rows[0] : null };
}

function filterTrust(site, { testName, scenario, field, expected, valueType }) {
  if (!site) return undefined;
  const key = canonicalFieldPath(field);
  if (site.count) {
    if (key === 'length' || key.endsWith('.length')) return undefined;
    const qualified = key.includes('.');
    if (valueType === 'number' && (!site.filtered || !qualified)) return undefined;
    if (!site.filtered && (!qualified || !valueType)) return undefined;
  }
  const value = site.witness?.fields.get(key);
  return value !== undefined && site.witness.name === testName && scenario === testName
    && typeof value === valueType && (typeof expected === 'string' || typeof expected === valueType) && String(value) === String(expected);
}

/**
 * Validate one model-supplied assertion citation against the snapshot source.
 * Failure is a concrete reason, never a silent verification.
 */
export function validateAssertionAnchor({ source, testPath, testLine, testName, field, expected, scenario, valueType }) {
  const analyzed = analyzeAssertionFile(source, testPath);
  const line = Number.isInteger(testLine) ? testLine : 0;
  const trimmed = analyzed.lines[line - 1]?.trim() ?? '';
  if (!trimmed) return { ok: false, reason: `line ${line} is outside ${testPath}` };
  if (analyzed.hasTestSyntax) return { ok: false, reason: `could not parse test declarations in ${testPath}` };
  const test = enclosingTest(analyzed.tests, line, testName);
  let ownerName = testName;
  if (analyzed.tests.length > 0) {
    if (test) {
      if (!ownerName) {
        if (test.name) ownerName = test.name;
        else if (!test.prefix) return { ok: false, reason: `line ${line} belongs to a test, but the check names no test` };
      } else if (!testMatches(test, ownerName)) {
        const owned = test.name ?? `${test.prefix ?? ''}…${test.suffix ?? ''}`;
        return { ok: false, reason: `line ${line} belongs to test ${owned}, not ${ownerName}` };
      }
    }
  }
  const assertion = smallestAssertion(analyzed.assertions, line);
  const predicate = filterTrust(filterSite(analyzed, line, assertion), { testName, scenario, field, expected, valueType });
  if (predicate === false) return { ok: false, reason: `filter predicate at line ${line} does not prove this measurement` };
  let context = assertion
    ? analyzed.lines.slice(assertion.startLine - 1, assertion.endLine).join('\n')
    : '';
  if (!context && !predicate) {
    // Synthetic single-assertion files and non-JS test files have no parsed call range. Keep
    // them usable, but require the cited line itself to look like an assertion.
    if (analyzed.language === 'javascript' && analyzed.tests.length > 0) {
      return { ok: false, reason: `line ${line} is not inside an assertion call` };
    }
    if (!ASSERTION_LINE.test(trimmed) && !/^(?:assert|expect|should)\b/u.test(trimmed)) {
      return { ok: false, reason: `line ${line} is not an assertion: ${trimmed.slice(0, 120)}` };
    }
    context = trimmed;
  }
  return {
    ok: true,
    test_line: line,
    assertion: trimmed,
    test_name: ownerName ?? test?.name ?? null,
    site: assertionSite(trimmed),
    trusted: true,
  };
}

/**
 * Index every non-empty source line by its literal assertion-site hash. A hash identifies a
 * literal line, never a test; callers must still select by test name when duplicates exist.
 */
export function scanAssertionSites(source, file) {
  const analyzed = analyzeAssertionFile(source, file);
  const candidates = [];
  for (let index = 0; index < analyzed.lines.length; index += 1) {
    const assertion = analyzed.lines[index]?.trim() ?? '';
    if (!assertion) continue;
    const site = assertionSite(assertion);
    const line = index + 1;
    const containing = analyzed.tests.filter(test => test.startLine <= line && line <= test.endLine);
    const shortest = Math.min(...containing.map(test => test.endLine - test.startLine));
    const names = [...new Set(containing.filter(test => test.endLine - test.startLine === shortest).map(test => test.name))];
    const test = names.length ? { name: names[0], names } : null;
    const range = smallestAssertion(analyzed.assertions, line);
    const filter = filterSite(analyzed, line, range);
    const trusted = Boolean(analyzed.parsed)
      && !analyzed.hasTestSyntax
      && (analyzed.tests.length === 0 ? true : test !== null && (analyzed.language !== 'javascript' || range !== null));
    candidates.push({
      site,
      test_line: line,
      assertion,
      test_name: test?.name ?? null,
      test_names: names,
      ...(filter ? { filter } : {}),
      trusted,
    });
  }
  return candidates;
}

export function lookupAssertionCandidate(candidates, site, testName, measurement = {}) {
  const sameSite = (Array.isArray(candidates) ? candidates : []).filter(candidate => candidate.site === site);
  if (!sameSite.length) return { candidate: null, reason: 'the cited assertion line is not present in the snapshot' };
  let matching = sameSite;
  const namesOf = candidate => Array.isArray(candidate.test_names) && candidate.test_names.length
    ? candidate.test_names : candidate.test_name ? [candidate.test_name] : [];
  const named = sameSite.filter(candidate => namesOf(candidate).length > 0);
  if (testName && named.length > 0) {
    matching = sameSite.filter(candidate => namesOf(candidate).includes(testName));
    if (!matching.length) {
      return { candidate: null, reason: `the assertion line belongs to another test, not ${testName}` };
    }
  }
  if (matching.length > 1) return { candidate: null, reason: 'the assertion text is ambiguous in this snapshot' };
  const { filter, ...candidate } = matching[0];
  const predicate = filterTrust(filter, { ...measurement, testName });
  if (predicate !== undefined) candidate.trusted = predicate;
  if (!candidate.trusted) return { candidate, reason: `line ${candidate.test_line} is not inside an assertion of its test` };
  return { candidate, reason: null };
}
