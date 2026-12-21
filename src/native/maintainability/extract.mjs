// Deterministic signature extraction from a directory tree. Two adapters: JS/TS through
// `@babel/parser` in this process, Python through the standard-library `ast` in one child
// interpreter. Nothing here counts groups or judges meaning: it reports what the syntax says.

import { createHash } from 'node:crypto';
import { readBoundedSource } from '../bounded-source.mjs';
import path from 'node:path';
import { sourceSpan } from '../../domain/source-span.mjs';
import { unparsedRecord } from '../../domain/unparsed-record.mjs';
import { JS_EXTENSIONS, parseJavaScript } from '../scan/js-parse.mjs';
import { runPythonChild } from '../scan/python-child.mjs';

/** Extensions each adapter owns. Anything else is `unsupported-syntax` for its paths. */
const PYTHON_EXTENSIONS = new Set(['.py', '.pyi']);

const SKIP_DIRECTORIES = new Set(['node_modules', '.git', '.review', 'dist', 'build', 'out', 'coverage', 'vendor', '__pycache__', '.venv', 'venv']);
const skipDirectory = name => SKIP_DIRECTORIES.has(name) || name.startsWith('.');

export function supportedSource(file) {
  const extension = path.extname(file).toLowerCase();
  return (JS_EXTENSIONS.has(extension) || PYTHON_EXTENSIONS.has(extension))
    && !file.split('/').slice(0, -1).some(skipDirectory);
}

/**
 * The Python side of the extraction, run once per analysis. Reads one JSON request from stdin and
 * writes one JSON reply to stdout; a file it cannot parse becomes an entry, never an exception.
 *
 * @param {string} source
 */
const PYTHON_SCRIPT = String.raw`
import ast, hashlib, json, sys

def direct_bindings(tree, parents):
    scopes = {}
    for node in ast.walk(tree):
        if not isinstance(node, (ast.Import, ast.ImportFrom, ast.Assign, ast.AnnAssign, ast.AugAssign, ast.NamedExpr)):
            continue
        owner = parents[node]
        while not isinstance(owner, (ast.Module, ast.ClassDef, ast.FunctionDef, ast.AsyncFunctionDef, ast.Lambda)):
            owner = parents[owner]
        bindings = scopes.setdefault(owner, {})
        if isinstance(node, (ast.Import, ast.ImportFrom)):
            for alias in node.names:
                name = alias.asname or alias.name.split('.')[0]
                bindings.setdefault(name, []).append((getattr(node, 'module', None), getattr(node, 'level', None), alias.name))
        else:
            for target in node.targets if isinstance(node, ast.Assign) else [node.target]:
                if isinstance(target, ast.Name):
                    bindings.setdefault(target.id, []).append(ast.dump(node))
    return scopes

def site(node):
    if not item.get('compare'):
        return {}
    scope = []
    sources = []
    names = {n.id for n in ast.walk(node) if isinstance(n, ast.Name)}
    parent = parents.get(node)
    while parent:
        if parent in scopes:
            sources.extend((name, scopes[parent][name]) for name in sorted(names) if name in scopes[parent])
        if isinstance(parent, ast.ClassDef):
            scope.append(('class', parent.name))
        elif isinstance(parent, (ast.FunctionDef, ast.AsyncFunctionDef, ast.Lambda)):
            scope.append((type(parent).__name__, getattr(parent, 'name', None), ast.dump(parent.args)))
        elif isinstance(parent, ast.Call):
            scope.append(ast.dump(parent.func))
        elif isinstance(parent, ast.Assign):
            scope.append([ast.dump(t) for t in parent.targets])
        parent = parents.get(parent)
    shape = json.dumps([scope, ast.dump(node), sources])
    return {'site': hashlib.sha256(shape.encode()).hexdigest()}

request = json.loads(sys.stdin.buffer.read())
out = []
errors = []
for item in request.get('files', []):
    try:
        if 'source' in item:
            source = item['source']
        else:
            with open(item['abs'], 'r', encoding='utf-8', errors='replace') as handle:
                source = handle.read()
        tree = ast.parse(source, filename=item['path'])
    except (SyntaxError, ValueError) as error:
        errors.append({'path': item['path'], 'reason': 'syntax', 'message': type(error).__name__})
        continue
    except OSError:
        errors.append({'path': item['path'], 'reason': 'unreadable', 'message': 'OSError'})
        continue
    if item.get('compare'):
        parents = {child: n for n in ast.walk(tree) for child in ast.iter_child_nodes(n)}
        scopes = direct_bindings(tree, parents)
    calls = {}
    for node in ast.walk(tree):
        if isinstance(node, ast.Call):
            names = [k.arg for k in node.keywords if k.arg]
            if len(names) >= 2:
                calls[node] = sorted(set(names))
    for node in ast.walk(tree):
        if not isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            continue
        args = node.args
        if any(isinstance(a, ast.Tuple) for a in list(args.args)):
            continue
        params = [a.arg for a in list(args.posonlyargs) + list(args.args) + list(args.kwonlyargs) if a.arg not in ('self', 'cls')]
        params = sorted(set(params))
        if len(params) < 2:
            continue
        role = 'definition'
        body = [s for s in node.body if not (isinstance(s, ast.Expr) and isinstance(s.value, ast.Constant) and isinstance(s.value.value, str))]
        if len(body) == 1 and isinstance(body[0], ast.Return) and isinstance(body[0].value, ast.Call):
            forwarded = [k.arg for k in body[0].value.keywords if k.arg]
            forwarded += [a.id for a in body[0].value.args if isinstance(a, ast.Name)]
            if set(params) <= set(forwarded):
                role = 'forwarder'
                calls.pop(body[0].value, None)
        out.append({
            **site(node),
            'path': item['path'],
            'language': 'python',
            'name': node.name,
            'params': params,
            'lineStart': node.lineno,
            'lineEnd': getattr(node, 'end_lineno', node.lineno),
            'role': role,
        })
    for node, names in calls.items():
        out.append({
            **site(node),
            'path': item['path'],
            'language': 'python',
            'name': None,
            'params': names,
            'lineStart': node.lineno,
            'lineEnd': getattr(node, 'end_lineno', node.lineno),
            'role': 'call-site',
        })
out.sort(key=lambda s: (s['path'], s['lineStart'], s['role'], s['name'] or '', s['params']))
json.dump({'signatures': out, 'errors': errors}, sys.stdout)
`;

/**
 * Walks a tree and returns the executable files the analysis may read, sorted by path. Files over
 * the size limit are reported, never opened, so a minified bundle cannot buy the scan's whole budget.
 *
 * @param {{ rootDir: string, config: object, classify: (filePath: string) => string }} input
 */
export async function collectExecutableFiles({ rootDir, config, classify, now = null, deadline = null, maxSkipped = Infinity }) {
  const found = [];
  const skipped = [];
  const queue = [''];
  let truncated = false;
  while (queue.length > 0) {
    if (now && deadline !== null && now() > deadline) { truncated = true; break; }
    const relative = queue.shift();
    const absolute = relative ? path.join(rootDir, relative) : rootDir;
    let entries;
    try {
      entries = await readDirSorted(absolute);
    } catch {
      continue;
    }
    for (const entry of entries) {
      // A directory with a thousand entries is one queue iteration: the budget has to be checked
      // per entry too, or a flat tree overruns the deadline it was given.
      if (now && deadline !== null && now() > deadline) { truncated = true; break; }
      const child = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (skipDirectory(entry.name)) continue;
        queue.push(child);
        continue;
      }
      if (!entry.isFile()) continue;
      if (classify(child) !== 'executable') continue;
      if (found.length >= config.maxScanFiles) {
        // Past the file ceiling the walk keeps going only to report what it did not read; an
        // unbounded excess list would hold the whole tree in memory for that reason alone.
        if (skipped.length < maxSkipped) skipped.push(unparsedRecord(child, 'max-scan-files'));
        else truncated = true;
        continue;
      }
      found.push(child);
    }
  }
  return { paths: found.sort(), skipped, truncated };
}

async function readDirSorted(dir) {
  const { readdir } = await import('node:fs/promises');
  const entries = await readdir(dir, { withFileTypes: true });
  return entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/**
 * Extracts signatures and call-sites from one directory tree.
 *
 * @param {{
 *   rootDir: string,
 *   paths: string[],
 *   comparePaths?: Set<string>,
 *   readSource?: (relative: string) => Promise<{ source: string }>,
 *   config: object,
 *   now?: () => number,
 *   pythonBin?: string,
 *   loadParser?: () => Promise<{ parse: Function }>,
 *   spawnSync?: Function,
 * }} input
 * @returns {Promise<{
 *   status: 'ok'|'failed',
 *   signatures: Array<object>,
 *   unparsedFiles: Array<unparsedRecord(string, string)>,
 *   failures: Array<{ path: string|null, reason: string, message: string }>,
 *   languages: Array<{ language: string, parser: string, filesParsed: number, filesFailed: number }>,
 *   truncated: boolean,
 *   filesRead: number,
 *   filesSkipped: number,
 *   elapsedMs: number,
 * }>}
 */
export async function extractSignatures({
  rootDir,
  paths,
  comparePaths = new Set(),
  readSource,
  config,
  now = Date.now,
  pythonBin = 'python',
  loadParser = () => import('@babel/parser'),
  spawnSync = null,
}) {
  const started = now();
  const deadline = started + config.maxScanMs;
  const signatures = [];
  const unparsedFiles = [];
  const failures = [];
  const counts = {
    javascript: { language: 'javascript', parser: '@babel/parser', filesParsed: 0, filesFailed: 0 },
    python: { language: 'python', parser: 'ast', filesParsed: 0, filesFailed: 0 },
  };
  const pythonFiles = [];
  let filesRead = 0;
  let filesSkipped = 0;
  let truncated = false;
  let parser = null;
  let parserError = null;

  for (const relative of paths) {
    if (now() > deadline) {
      truncated = true;
      filesSkipped += 1;
      continue;
    }
    const absolute = path.join(rootDir, relative);
    const extension = path.extname(relative).toLowerCase();
    const jsPlugins = JS_EXTENSIONS.get(extension);
    if (!jsPlugins && !PYTHON_EXTENSIONS.has(extension)) {
      unparsedFiles.push(unparsedRecord(relative, 'unsupported-syntax'));
      continue;
    }
    let source;
    if (readSource) {
      ({ source } = await readSource(relative));
    } else {
      const read = await readBoundedSource(absolute, { maxFileBytes: config.maxFileBytes, tooLargeReason: 'too-large', rejectNul: true });
      if (read.reason) {
        unparsedFiles.push(unparsedRecord(relative, read.reason));
        if (read.stage === 'stat') counts[jsPlugins ? 'javascript' : 'python'].filesFailed += 1;
        continue;
      }
      source = read.source;
    }
    const compare = comparePaths.has(relative) && !source.includes('\ufffd');
    filesRead += 1;
    if (PYTHON_EXTENSIONS.has(extension)) {
      pythonFiles.push(compare || readSource ? { path: relative, source, compare } : { path: relative, abs: absolute });
      continue;
    }
    if (!parser && !parserError) {
      try {
        parser = await loadParser();
      } catch (error) {
        parserError = error;
      }
    }
    if (!parser) {
      counts.javascript.filesFailed += 1;
      unparsedFiles.push(unparsedRecord(relative, 'unavailable-parser'));
      continue;
    }
    const parsed = parseJavaScriptFile({ relative, source, plugins: jsPlugins, parser, compare });
    if (parsed.error) {
      counts.javascript.filesFailed += 1;
      unparsedFiles.push(unparsedRecord(relative, 'syntax'));
      continue;
    }
    counts.javascript.filesParsed += 1;
    signatures.push(...parsed.signatures);
  }

  if (pythonFiles.length > 0) {
    const python = await runPythonAdapter({ files: pythonFiles, pythonBin, timeoutMs: Math.max(1000, deadline - now()), spawnSync });
    if (python.status === 'timeout') {
      truncated = true;
      unparsedFiles.push(unparsedRecord('<python-adapter>', 'analysis-budget-exhausted'));
    } else if (python.status === 'failed' && python.reason === 'analysis-budget-exhausted') {
      // The budget ran out before the child answered: the scan is partial, not broken.
      truncated = true;
      unparsedFiles.push(unparsedRecord('<python-adapter>', 'analysis-budget-exhausted'));
    } else if (python.status === 'failed') {
      failures.push({ path: null, reason: python.reason, message: python.message });
      counts.python.filesFailed += pythonFiles.length;
      for (const file of pythonFiles) unparsedFiles.push(unparsedRecord(file.path, python.reason));
    } else {
      signatures.push(...python.signatures);
      counts.python.filesParsed += pythonFiles.length - python.errors.length;
      counts.python.filesFailed += python.errors.length;
      for (const error of python.errors) unparsedFiles.push(unparsedRecord(error.path, error.reason === 'syntax' ? 'syntax' : error.reason));
    }
  }

  if (parserError) failures.push({ path: null, reason: 'unavailable-parser', message: String(parserError?.message ?? parserError) });

  const uniqueUnparsed = dedupeByPath(unparsedFiles);
  return {
    status: failures.length > 0 ? 'failed' : 'ok',
    signatures: sortSignatures(signatures),
    unparsedFiles: uniqueUnparsed.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)),
    failures,
    languages: [counts.javascript, counts.python].filter(entry => entry.filesParsed > 0 || entry.filesFailed > 0),
    truncated,
    filesRead,
    filesSkipped,
    elapsedMs: now() - started,
  };
}

function dedupeByPath(list) {
  const seen = new Set();
  const out = [];
  for (const entry of list) {
    if (seen.has(entry.path)) continue;
    seen.add(entry.path);
    out.push(entry);
  }
  return out;
}

function sortSignatures(signatures) {
  return signatures.sort((a, b) => {
    if (a.path !== b.path) return a.path < b.path ? -1 : 1;
    if (a.lineStart !== b.lineStart) return a.lineStart - b.lineStart;
    if (a.role !== b.role) return a.role < b.role ? -1 : 1;
    const nameA = a.name ?? '';
    const nameB = b.name ?? '';
    if (nameA !== nameB) return nameA < nameB ? -1 : 1;
    return a.params.join(',') < b.params.join(',') ? -1 : a.params.join(',') > b.params.join(',') ? 1 : 0;
  });
}

/**
 * One file through `@babel/parser`. A dialect the first plugin set rejects gets one documented
 * second attempt; when both fail the file is unparsed, never silently empty.
 */
function parseJavaScriptFile({ relative, source, plugins, parser, compare }) {
  const ast = parseJavaScript({ relative, source, plugins, parser });
  return ast ? { signatures: collectJavaScript(relative, ast, compare) } : { error: true };
}

// Keep syntax but not its position. The enclosing names distinguish
// identical methods or calls that moved to another responsibility in the same file.
const TRIVIA = new Set(['loc', 'start', 'end', 'leadingComments', 'trailingComments', 'innerComments', 'extra']);
function syntaxDigest(node, bindings = []) {
  const sources = new Set();
  const syntax = JSON.stringify(node, (key, value) => {
    if (TRIVIA.has(key)) return undefined;
    if (value?.type === 'Identifier') sources.add(value.name);
    return value;
  });
  const hash = createHash('sha256').update(syntax);
  for (const names of bindings) {
    for (const name of sources) {
      if (names.has(name)) hash.update(JSON.stringify([name, names.get(name)]));
    }
  }
  return hash.digest('hex');
}

// A stable call spelling alone is not evidence if the callee or an actual value
// is rebound. Track direct sources by name, conservatively including shadowing.
function record(bindings, id, value) {
  if (id?.type === 'ObjectPattern') {
    for (const prop of id.properties) record(bindings, prop.value ?? prop.argument, [value, prop]);
  } else if (id?.type === 'ArrayPattern') {
    id.elements.forEach((element, index) => record(bindings, element, [value, index]));
  } else if (id?.type === 'AssignmentPattern') {
    record(bindings, id.left, [value, id.right]);
  } else if (id?.type === 'Identifier') {
    const values = bindings.get(id.name) ?? [];
    values.push(syntaxDigest(value));
    bindings.set(id.name, values);
  }
}

function siteFingerprinter(ast) {
  const parents = new WeakMap();
  const scopes = new WeakMap();
  walk(ast, (node, parent) => {
    parents.set(node, parent);
    const bindings = !parent || isFunctionNode(node) ? new Map() : scopes.get(parent);
    scopes.set(node, bindings);
    if (isFunctionNode(node)) node.params.forEach((param, index) => record(bindings, param, index));
    if (node.type === 'ImportDeclaration') {
      for (const specifier of node.specifiers) record(bindings, specifier.local, [node.source, specifier]);
    }
    if (node.type === 'VariableDeclarator') record(bindings, node.id, node.init);
    if (node.type === 'AssignmentExpression') record(bindings, node.left, node);
  });
  return (node, role) => {
    const scope = [];
    const sources = new Set();
    for (let owner = parents.get(node); owner; owner = parents.get(owner)) {
      scope.push([owner.type, owner.id ?? owner.key ?? owner.callee ?? owner.left]);
      sources.add(scopes.get(owner));
    }
    // A named record parameter declares a contract independently of what the
    // function returns. Keep its entire header (aliases, defaults and types),
    // but compare nested calls and declarations at their own sites. Forwarders
    // need the body: their call is deliberately folded into the declaration.
    const recordContract = role === 'definition' && node.type === 'FunctionDeclaration' && node.id
      && node.params.length === 1 && node.params[0].type === 'ObjectPattern';
    const syntax = recordContract ? { ...node, body: undefined } : node;
    return { site: syntaxDigest([scope, syntax], sources) };
  };
}

function collectJavaScript(relative, ast, compare) {
  const signatures = [];
  const forwarderCalls = new Set();
  const firstPass = [];
  const site = compare ? siteFingerprinter(ast) : () => ({});
  walk(ast, (node, parent) => {
    if (isFunctionNode(node)) {
      const params = parameterNames(node.params);
      if (!params) return;
      if (params.length < 2) return;
      const role = isForwarder(node) ? 'forwarder' : 'definition';
      if (role === 'forwarder') {
        const call = forwarderCall(node);
        if (call) forwarderCalls.add(call);
      }
      firstPass.push({
        ...site(node, role),
        path: relative,
        language: 'javascript',
        name: functionName(node, parent),
        params,
        ...sourceSpan(node.loc?.start?.line ?? 0, node.loc?.end?.line ?? node.loc?.start?.line ?? 0),
        role,
      });
      return;
    }
    if (node.type === 'CallExpression') {
      if (forwarderCalls.has(node)) return;
      const names = [];
      for (const argument of node.arguments) {
        const fromArgument = argumentNames(argument);
        if (!fromArgument) return;
        names.push(...fromArgument);
      }
      if (names.length < 2) return;
      firstPass.push({
        ...site(node),
        path: relative,
        language: 'javascript',
        name: null,
        params: [...new Set(names)].sort(),
        ...sourceSpan(node.loc?.start?.line ?? 0, node.loc?.end?.line ?? node.loc?.start?.line ?? 0),
        role: 'call-site',
      });
    }
  });

  for (const entry of firstPass) if (entry) signatures.push(entry);
  return signatures;
}

const FUNCTION_TYPES = new Set([
  'FunctionDeclaration',
  'FunctionExpression',
  'ArrowFunctionExpression',
  'ClassMethod',
  'ObjectMethod',
  'ClassPrivateMethod',
]);

function isFunctionNode(node) {
  return FUNCTION_TYPES.has(node.type);
}

/**
 * Parameter names, or `null` when a parameter cannot be represented as a name. An object pattern
 * contributes its property keys: `charge({ userId, tenantId })` takes two named values, and
 * dropping them would hide the most common shape of a repeated group.
 */
function parameterNames(params) {
  const names = [];
  for (const parameter of params ?? []) {
    if (!collectParameterNames(parameter, names)) return null;
  }
  return [...new Set(names)].sort();
}

function collectParameterNames(parameter, names) {
  if (!parameter || typeof parameter !== 'object') return false;
  switch (parameter.type) {
    case 'Identifier':
      names.push(parameter.name);
      return true;
    case 'AssignmentPattern':
      return collectParameterNames(parameter.left, names);
    case 'RestElement':
      return parameter.argument ? collectParameterNames(parameter.argument, names) : false;
    case 'TSParameterProperty':
      // Babel stores the wrapped parameter in `parameter`, not `argument`.
      return collectParameterNames(parameter.parameter ?? parameter.argument, names);
    case 'ObjectPattern':
      for (const property of parameter.properties ?? []) {
        if (property.type === 'RestElement') continue;
        if (property.computed) return false;
        const key = property.key;
        const name = key?.type === 'Identifier' ? key.name : typeof key?.value === 'string' ? key.value : null;
        if (!name) return false;
        names.push(name);
      }
      return true;
    default:
      return false;
  }
}

/**
 * Names one call argument spells: a bare identifier or object-literal keys. Other shapes
 * (`request.amount`, a literal, a nested call) name nothing and contribute nothing, but they do not
 * invalidate the site. Spread and computed keys do: the names they carry are not written down.
 */
function argumentNames(argument) {
  if (argument?.type === 'Identifier') return [argument.name];
  if (argument?.type === 'SpreadElement') return null;
  if (argument?.type !== 'ObjectExpression') return [];
  const names = [];
  for (const property of argument.properties ?? []) {
    if (property.type !== 'ObjectProperty' || property.computed) return null;
    const key = property.key;
    const name = key?.type === 'Identifier' ? key.name : typeof key?.value === 'string' ? key.value : null;
    if (!name) return null;
    names.push(name);
  }
  return names;
}

function functionName(node, parent = null) {
  if (node.id?.name) return node.id.name;
  if (parent?.type === 'VariableDeclarator' && parent.id?.type === 'Identifier') return parent.id.name;
  if (parent?.type === 'AssignmentExpression' && parent.left?.type === 'Identifier') return parent.left.name;
  if (node.key?.name) return node.key.name;
  if (node.key?.value && typeof node.key.value === 'string') return node.key.value;
  return null;
}

function forwarderCall(node) {
  if (node.type === 'ArrowFunctionExpression' && node.body?.type === 'CallExpression') return node.body;
  const body = node.type === 'ArrowFunctionExpression' && node.body?.type !== 'BlockStatement'
    ? node.body
    : singleStatement(node.body);
  if (!body) return null;
  const statement = body.type === 'ReturnStatement' ? body.argument : body.type === 'ExpressionStatement' ? body.expression : null;
  return statement?.type === 'CallExpression' ? statement : null;
}

function singleStatement(body) {
  if (body?.type !== 'BlockStatement') return null;
  const statements = body.body ?? [];
  return statements.length === 1 ? statements[0] : null;
}

function isForwarder(node) {
  const call = forwarderCall(node);
  if (!call) return false;
  const params = parameterNames(node.params) ?? [];
  if (params.length === 0) return false;
  const forwarded = new Set([
    ...call.arguments.filter(argument => argument?.type === 'Identifier').map(argument => argument.name),
  ]);
  return params.every(name => forwarded.has(name));
}

/** Walks any Babel or Python-shaped JSON tree by structural recursion over object properties. */
function walk(node, visit, parent = null) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) walk(item, visit, parent);
    return;
  }
  if (typeof node.type === 'string') visit(node, parent);
  for (const [key, value] of Object.entries(node)) {
    if (key === 'loc' || key === 'leadingComments' || key === 'trailingComments') continue;
    if (value && typeof value === 'object') walk(value, visit, node);
  }
}

export { walk as walkAst };

/**
 * Python through one child interpreter: the adapter answers with signatures or with a reason the
 * analysis can record. A missing interpreter is `no-interpreter`, never a silent skip.
 */
async function runPythonAdapter({ files, pythonBin, timeoutMs, spawnSync }) {
  const child = await runPythonChild({ script: PYTHON_SCRIPT, files, pythonBin, timeoutMs, spawnSync });
  if (child.status !== 'ok') return { status: 'failed', reason: child.reason, message: child.message };
  const payload = child.payload;
  return {
    status: 'ok',
    signatures: Array.isArray(payload?.signatures) ? payload.signatures : [],
    errors: Array.isArray(payload?.errors) ? payload.errors : [],
  };
}
