import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const REMOVE = { recursive: true, force: true, maxRetries: 20, retryDelay: 250 };

test('Given a provisioned runtime, When the native engine loads, Then all entries come from that runtime', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'review-resolution-'));
  t.after(() => rm(root, REMOVE));
  const packageRoot = path.join(root, 'node_modules', '@oh-my-pi', 'pi-coding-agent');
  await mkdir(packageRoot, { recursive: true });
  await writeFile(path.join(root, 'package.json'), '{}\n');
  await writeFile(path.join(packageRoot, 'package.json'), JSON.stringify({
    name: '@oh-my-pi/pi-coding-agent', version: '1.0.0', type: 'module', exports: { './*': './*.mjs' },
  }));
  const entries = {
    'config/settings': 'Settings',
    'config/model-registry': 'ModelRegistry',
    'sdk': 'discoverAuthStorage',
    'session/session-manager': 'SessionManager',
    'task/index': 'TaskTool',
    'utils/event-bus': 'EventBus',
    'registry/agent-registry': 'MAIN_AGENT_ID',
  };
  for (const [entry, symbol] of Object.entries(entries)) {
    const file = path.join(packageRoot, `${entry}.mjs`);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, `export const ${symbol} = ${JSON.stringify(`isolated:${symbol}`)};\n`);
  }
  const engine = new URL('../src/native/task-engine.mjs', import.meta.url).href;
  const code = `import {loadOmpEngine} from ${JSON.stringify(engine)}; console.log(JSON.stringify(await loadOmpEngine()));`;
  const child = spawnSync('bun', ['-e', code], {
    encoding: 'utf8', windowsHide: true, timeout: 60000, cwd: root,
    env: { ...process.env, OMP_REVIEW_KIT_RUNTIME_ROOT: root },
  });
  assert.equal(child.status, 0, child.stderr);
  const loaded = JSON.parse(child.stdout);
  for (const symbol of Object.values(entries)) assert.equal(loaded[symbol], `isolated:${symbol}`);
  const incomplete = path.join(root, 'incomplete');
  await mkdir(incomplete);
  await writeFile(path.join(incomplete, 'package.json'), '{}\n');
  const escaped = spawnSync('bun', ['-e', code], {
    encoding: 'utf8', windowsHide: true, timeout: 60000, cwd: root,
    env: { ...process.env, OMP_REVIEW_KIT_RUNTIME_ROOT: incomplete },
  });
  assert.notEqual(escaped.status, 0);
  assert.match(escaped.stderr, /resolved OMP entry outside the pinned runtime/);
});

test('Given different workspaces and OMP preferences, When kit agents start, Then AST search stays local to the review', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'review-native-search-'));
  t.after(() => rm(root, REMOVE));
  const engine = new URL('../src/native/task-engine.mjs', import.meta.url).href;
  const extension = new URL('../src/extension.mjs', import.meta.url).href;
  const code = `
    import assert from 'node:assert/strict';
    import { join } from 'node:path';
    import { mkdir, readdir } from 'node:fs/promises';
    import { STRUCTURAL_OVERLAY } from ${JSON.stringify(engine)};
    import initExtension from ${JSON.stringify(extension)};
    import { Settings, withActiveSettings } from '@oh-my-pi/pi-coding-agent/config/settings';
    import { cfgAstGrepEnabled } from '@oh-my-pi/pi-coding-agent/tools/settings';
    import { parseAgent } from '@oh-my-pi/pi-coding-agent/task/agents';
    import { createSubagentSettings } from '@oh-my-pi/pi-coding-agent/task/executor';
    import { createTools, resolveBuiltinToolPlan } from '@oh-my-pi/pi-coding-agent/tools/index';
    const roles = [
      'review-context-scout', 'review-risk-hunter', 'review-finding-verifier',
      'review-maintainability', 'review-evidence-reconciler', 'reviewer-kit',
    ];
    for (const value of [undefined, false, true]) {
      const cwd = join(process.argv[1], 'repo-' + value);
      await mkdir(cwd);
      const base = Settings.isolated(value === undefined ? {} : { astGrep: { enabled: value } });
      const settings = createSubagentSettings(base.overlay(STRUCTURAL_OVERLAY), {});
      assert.equal(cfgAstGrepEnabled.get(settings), true);
      const tools = await createTools({
        cwd, settings, enableLsp: false, hasUI: false, hasEditTool: false,
        getSessionFile: () => undefined, restrictToolNames: true,
      }, ['ast_grep']);
      const search = tools.find(tool => tool.name === 'ast_grep');
      assert.ok(search);
      await Bun.write(join(cwd, 'example.go'), 'package example\\nfunc answer() int { return 73 }\\n');
      const result = await search.execute('offline', { pat: 'func answer() int { $$$ }', path: 'example.go', lang: 'go' });
      assert.match(result.content[0].text, /return 73/);
      for (const role of roles) {
        const file = join(process.cwd(), 'agents', role + '.md');
        const agent = parseAgent(file, await Bun.file(file).text(), 'extension');
        // Explicit tool lists are filtered again by the SDK after registry construction.
        assert.ok(agent.tools.includes('ast_grep'), role);
        const plan = await resolveBuiltinToolPlan({
          cwd, settings, enableLsp: false, requireYieldTool: true, restrictToolNames: true,
        }, agent.tools);
        for (const name of ['read', 'grep', 'ast_grep', 'yield']) assert.ok(plan.names.includes(name), role);
        for (const name of ['ast_edit', 'edit', 'write', 'task']) assert.ok(!plan.names.includes(name), role);
      }
      assert.equal(cfgAstGrepEnabled.get(base), value === true);
      assert.equal(base.isConfigured(cfgAstGrepEnabled), value !== undefined);
      assert.deepEqual(await readdir(cwd), ['example.go']);
    }

    // Diagnostics are launched by the interactive extension, outside the native host.
    const cwd = process.argv[1];
    const parent = await Settings.init({ cwd, agentDir: cwd, inMemory: true, overrides: { 'astGrep.enabled': false } });
    const handlers = new Map();
    let active;
    initExtension({
      on: (name, handler) => handlers.set(name, handler), registerCommand() {},
      getActiveTools: () => active, setActiveTools: async tools => { active = tools; },
      logger: { warn: message => assert.fail(message) },
    });
    const start = handlers.get('session_start');
    const diagnostics = ['slop', 'slop-scout', 'slop-verifier', 'review-range-auditor'];
    for (const name of [...diagnostics, 'unrelated']) {
      const child = createSubagentSettings(parent, {});
      const target = diagnostics.includes(name);
      if (target) {
        const file = join(process.cwd(), 'agents', name + '.md');
        assert.ok(parseAgent(file, await Bun.file(file).text(), 'extension').tools.includes('ast_grep'), name);
      }
      active = ['read', 'grep'];
      await withActiveSettings(child, () => start({}, { cwd, agent: { kind: 'sub', name } }));
      assert.equal(cfgAstGrepEnabled.get(child), target);
      assert.deepEqual(active, target ? ['read', 'grep', 'ast_grep'] : ['read', 'grep']);
    }
    active = ['read', 'grep'];
    await start({}, { cwd, agent: { kind: 'sub', name: 'slop' } });
    await withActiveSettings(parent.overlay({}), () => start({}, { cwd, agent: { kind: 'main', name: 'slop' } }));
    assert.deepEqual(active, ['read', 'grep']);
    assert.equal(cfgAstGrepEnabled.get(parent), false);
  `;
  runSearchProbe(root, code);
});

test('Given a multilingual snapshot, When Go syntax is scoped, Then the contract and feature steps remain discoverable across packages', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'review-search-scope-'));
  t.after(() => rm(root, REMOVE));
  const engine = new URL('../src/native/task-engine.mjs', import.meta.url).href;
  runSearchProbe(root, String.raw`
    import assert from 'node:assert/strict';
    import { join } from 'node:path';
    import { STRUCTURAL_OVERLAY } from ${JSON.stringify(engine)};
    import { Settings } from '@oh-my-pi/pi-coding-agent/config/settings';
    import { createSubagentSettings } from '@oh-my-pi/pi-coding-agent/task/executor';
    import { createTools } from '@oh-my-pi/pi-coding-agent/tools/index';
    import { parseAgent } from '@oh-my-pi/pi-coding-agent/task/agents';

    const cwd = join(process.argv[1], 'snapshot');
    const files = {
      'api/internal/state.go': 'package api\nfunc status() string { return "delivery_state" }\n',
      'api/db/state.sql': 'SELECT delivery_state FROM orders;',
      'client/types.ts': 'export type Order = { delivery_state: string };',
      'web/view.tsx': 'export const render = order => <span>{order.delivery_state}</span>;',
      'bdd/order.feature': 'Feature: Orders\n  Scenario: Shipped\n    Then the order is shipped\n',
      'steps/order.py': '@then("the order is {state}")\ndef shipped(order, state):\n    assert order["delivery_state"] == state\n',
    };
    // A broad contract search spans more than OMP's first page of 20 files.
    const samples = Array.from({ length: 20 }, (_, i) => 'examples/sample-' + i + '.json');
    for (const path of samples) files[path] = '{"delivery_state":"pending"}';
    for (const [file, text] of Object.entries(files)) await Bun.write(join(cwd, file), text);
    const settings = createSubagentSettings(Settings.isolated({}).overlay(STRUCTURAL_OVERLAY), {});
    const tools = await createTools({
      cwd, settings, enableLsp: false, hasUI: false, hasEditTool: false,
      getSessionFile: () => undefined, restrictToolNames: true,
    }, ['ast_grep', 'grep']);
    const ast = tools.find(t => t.name === 'ast_grep');
    const grep = tools.find(t => t.name === 'grep');
    const result = await ast.execute('decl', {
      pat: 'func status() string { $$$ }', path: 'api/**/*.go', lang: 'go',
    });
    assert.equal(result.details.filesSearched, 1);
    assert.equal(result.details.matchCount, 1);
    assert.equal(result.details.parseErrorsTotal ?? 0, 0);
    const references = async pattern => {
      const paths = [];
      for (let page = 0; page < 2; page++) {
        const { details } = await grep.execute(pattern + page, { pattern, path: '.', skip: paths.length });
        paths.push(...details.files.map(f => f.replaceAll('\\', '/')));
        if (!details.truncated) return paths.sort();
        assert.ok(details.fileLimitReached, 'other truncation requires a narrower query');
      }
      assert.fail('the fixture must fit in two pages');
    };
    assert.deepEqual(await references('delivery_state'), [
      'api/db/state.sql', 'api/internal/state.go', 'client/types.ts', 'steps/order.py', 'web/view.tsx', ...samples,
    ].sort());
    // The parameterized step shares its stable text with the scenario, not the wire field.
    assert.deepEqual(await references('the order is'), ['bdd/order.feature', 'steps/order.py']);

    // The slop dispatcher delegates all file inspection to its two specialists.
    for (const role of [
      'review-context-scout', 'review-risk-hunter', 'review-finding-verifier', 'reviewer-kit',
      'review-maintainability', 'review-evidence-reconciler', 'review-range-auditor', 'slop-scout', 'slop-verifier',
    ]) {
      const file = join(process.cwd(), 'agents', role + '.md');
      const agent = parseAgent(file, await Bun.file(file).text(), 'extension');
      assert.match(agent.systemPrompt, /ast_grep.*\*\*\/\*\.go/, role);
      assert.match(agent.systemPrompt, /grep.*without a language filter/i, role);
      assert.match(agent.systemPrompt, /skip.*truncated/i, role);
      assert.match(agent.systemPrompt, /\.feature.*step definitions/i, role);
    }
  `);
});

function runSearchProbe(root, code) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(GIT_|OMP_|PI_)/i.test(key)));
  Object.assign(env, { HOME: root, USERPROFILE: root, PI_CODING_AGENT_DIR: root,
    OMP_REVIEW_KIT_TARGETS: path.join(root, 'targets.json'), GIT_CEILING_DIRECTORIES: path.dirname(root) });
  const child = spawnSync('bun', ['--no-install', '-e', code, root], {
    cwd: path.resolve(import.meta.dirname, '..'), env, encoding: 'utf8', windowsHide: true, timeout: 60_000,
  });
  assert.equal(child.status, 0, child.stderr);
}
