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
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(GIT_|OMP_|PI_)/i.test(key)));
  Object.assign(env, { HOME: root, USERPROFILE: root, PI_CODING_AGENT_DIR: root,
    OMP_REVIEW_KIT_TARGETS: path.join(root, 'targets.json'), GIT_CEILING_DIRECTORIES: path.dirname(root) });
  const child = spawnSync('bun', ['--no-install', '-e', code, root], {
    cwd: path.resolve(import.meta.dirname, '..'), env, encoding: 'utf8', windowsHide: true, timeout: 60_000,
  });
  assert.equal(child.status, 0, child.stderr);
});
