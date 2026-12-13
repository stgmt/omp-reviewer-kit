// The operator verifies the archive before extraction. Never infer the release or previous
// ownership from this script's checkout. Only names below can become discovery entries.
import { createHash } from 'node:crypto';
import {
  lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';

// Copied instructions may lack receipts. SHA-256 of each distinct tagged SKILL.md through v0.41.0,
// newest first (git show v<tag>:skills/<name>/SKILL.md, CRLF -> LF). No Git needed at install time.
const legacy = {
  'using-reviewer-kit': [
    '69912ad48b1f83f253044bfe816825b9430895aecb183861e773010b1b2a01e4', // 0.42.0
    '446924a07b20650d0280719d7bff40160298f9ec21de39dea553acb3e59b5f53', // 0.41.0
    'c00b51cef186f70f1fc0ed6e91a62537899b34724ca134fff0afcee766c8a881', // 0.40.1
    'ea2d8adef4f1b65cb3604d430c2863ff3446bbfbf2ea25de186556ffa488a7a3', // 0.39.5
    '1462ccb0690c4b75e67261b8482134732c665f005d96ec20a8d43bbfaa3322ad', // 0.39.4
    '796874dd28f2d747d38cc18d9ced0002a313bc8da733b091f56889e4dd566996', // 0.39.3
    '640db1397add4d87218241eee566f6f27d07f4b2a55801acab27a378bb78bf53', // 0.37.3
  ],
  'multi-stage-review': [
    'afa0e58ebc2eb110b1147e7ac2141be552d4705790bb170efe25a1ccb8edbb94',
    '204c899cd8f956a244e3f9baea56b10b5389dac89bbb16449ed3a2f84e16f275',
    'd47f2fb65d42712b3633a64440400c7aed457312995a4fe845a254de11ee5c0d',
    '6710b123dbffc2bde8124201797454ce74756a554bfcd9c908d8ca2cdfd39c27',
    '03fdb5a8712d7a404fd465e39131879edbf49cb8aa9901dc3a1ac45dd8423893',
    'c032054359a801688520f562c57d63ad6cc3e892fca30d56554bbdfd5e832dbe',
    '7443551f3a440aa8ab5cafe795e99e20e48b3f90ac401a8705256334043a69c9',
    '0166b7f3749bb70b50aed2a87dac2eb647b5387693299376c882dc77ab72535b',
    '1dae17b0f043c43a3ac7811bb80800ec95d19d386da2c4085fa20335a667b951',
    '0efb3efc9ddc939fd478b239c8398d4984bada187a156cc4af5270b9f13a6e50',
    '70e3f076fd33ef5d0c0b5856c06228af9552170a6a2868deced865169701ae68',
    '22fb6eb7d63f08884367f89a64db8e846cc9c927785422c693eaa81a63277f92',
    '1da5b0ef7482032e9e15c4ee0cdc99d65c72e6243367f62ab7dca76d4268a839',
    '21ef24723f55651acfd861846288251659b780a8957cf76c286ac668a1f263e0',
    'faa16a6a8299cadc9168127c71e020736d5cd993b4c3aaef6547fde966e4627c',
    'debca23df9b2e236b2085d2e9546d2c4c629a8c8e73d228695f6916c84105ed7',
    '418fee4d740bd1ef23db91fe5e8e1515887d3ffb9946a0064ccd457dac1e9774', // 0.3.0
  ],
  'reality-first-review': [
    '0a7a8462d13d973761f0f0d6e27f08b0c9ec586f1296cb687bf778d11c1f126d',
    '2013af70a31e7f2a071fa4a277bde94bef0dce73934828694dae460f50e43f4a',
    'a57a63bbd43e8991fcb362a571c71bdc0c277aba800c73d0b11c24e2b27986ac',
    'd607672d47b457daec8d3dcdf82e63df5a2ad508f0375ffb2578f3e3753c9368',
    '7857f31c931c26f05bfb9667ee207ae4fb1877832c18fa1794665685cea76552',
    'd7e16d78d582fbf11c83cd61cfad8af452714197f9c08a141b0c9276f0fe113b',
    '81c750bc99576124117bacc0705414871d24490b9646dd0f93120401e10c795f',
    '2422e5a2526fd5b3f5c07ed638f399b7b098e422c41d3d6b81c879e2c2b18acf',
    'aef11318162d156cd14538219b4734f7aa77970db507d0bfcfcf29eca8784eb1',
    'a332f019452a6661794a71c50bd7bad77bc879dfcb94235c27fce2650663d760',
    'de8fda145989be058a4e7a3146d0cc2c1e99ec45a91c579c3e2a06fa8fb91003',
    'f32bf58ea3e9445a8fdfcc8de8b681b408a3276119adbd3064180bc45e275d99', // 0.3.0
  ],
  'range-audit': ['ce9c431d68dfe2fef090d0cbfcf2a28ae51586a37e2a961e4aaab706e848dc04'],
  slop: ['6ad76dbf2c8e258e9f665d4b08d274ca2d4c4160dce70aa6db7e675fcac08c2a'],
};
const skills = Object.keys(legacy);
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
// Latin-1 is a reversible byte mapping, including for invalid UTF-8. Normalize *only* CRLF.
const fingerprint = bytes => sha256(Buffer.from(bytes.toString('latin1').replaceAll('\r\n', '\n'), 'latin1'));
const stat = file => lstatSync(file, { throwIfNoEntry: false });

function directory(dir, optional = false) {
  const info = stat(dir);
  if (!info && optional) return false;
  if (!info?.isDirectory()) throw new Error(`expected a real directory, not a link or missing path: ${dir}`);
  return true;
}

function readRegular(file) {
  const info = stat(file);
  if (!info?.isFile() || info.nlink !== 1) throw new Error(`expected an unlinked regular file: ${file}`);
  return readFileSync(file);
}

function readSkill(dir) {
  if (!directory(dir, true)) return null;
  const files = readdirSync(dir);
  if (files.length !== 1 || files[0] !== 'SKILL.md') throw new Error(`unexpected skill inventory: ${dir}`);
  return readRegular(path.join(dir, 'SKILL.md'));
}

function readRelease(root) {
  directory(root);
  if (stat(path.join(root, '.git'))) throw new Error('use an extracted release, not a working tree');
  const pkg = JSON.parse(readRegular(path.join(root, 'package.json')));
  if (pkg.name !== 'omp-reviewer-kit' || !/^\d+\.\d+\.\d+$/.test(pkg.version) || pkg.omp?.version !== pkg.version) {
    throw new Error(`invalid omp-reviewer-kit release: ${root}`);
  }
  const source = path.join(root, 'skills');
  directory(source);
  const entries = skills.map(name => {
    const bytes = readSkill(path.join(source, name));
    const header = bytes?.toString().match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)?.[1];
    if (!header?.split(/\r?\n/).includes(`name: ${name}`)) throw new Error(`invalid release skill: ${name}`);
    return { name, bytes, hash: sha256(bytes) };
  });
  return { version: pkg.version, entries };
}

function verifyInstalled(target, entries) {
  directory(path.dirname(target), true);
  directory(target, true);
  for (const { name, hash } of entries) {
    const installed = readSkill(path.join(target, name));
    if (!installed || sha256(installed) !== hash) throw new Error(`installed SHA-256 mismatch: ${name}`);
  }
}

function installedHashes(receipt) {
  if (!stat(receipt)) return {};
  const record = JSON.parse(readRegular(receipt));
  if (record.schema !== 'omp-reviewer-kit.dsh@1' || skills.some(name => !/^[a-f0-9]{64}$/.test(record.hashes?.[name]))) {
    throw new Error(`invalid DSH installation receipt: ${receipt}`);
  }
  return record.hashes;
}

export function recognizedLegacySkill(name, hash) {
  return Object.hasOwn(legacy, name) && legacy[name].includes(hash);
}

function planSkill(entry, target, previous) {
  const dest = path.join(target, entry.name);
  const current = readSkill(dest);
  if (!current) return { ...entry, dest, current, action: 'install' };
  if (current.equals(entry.bytes)) return { ...entry, dest, current, action: 'unchanged' };
  const actual = fingerprint(current);
  if (actual !== previous && actual !== fingerprint(entry.bytes) && !recognizedLegacySkill(entry.name, actual)) {
    throw new Error(`conflict: unrecognized user changes in ${dest} (LF SHA-256 ${actual})`);
  }
  return { ...entry, dest, current, action: 'update' };
}

function applyPlan({ target, state, receipt, plan, changes, move }) {
  mkdirSync(state, { recursive: true });
  const pending = path.join(state, 'pending');
  mkdirSync(pending); // exclusive: never reuse an interrupted delivery's staging area
  const undo = [];
  let backup;
  try {
    const hashes = Object.fromEntries(plan.map(({ name, bytes }) => [name, fingerprint(bytes)]));
    const stagedReceipt = path.join(pending, 'installed.json');
    writeFileSync(stagedReceipt, JSON.stringify({ schema: 'omp-reviewer-kit.dsh@1', hashes }), { flag: 'wx' });
    for (const { name, bytes } of changes) {
      const dir = path.join(pending, name);
      mkdirSync(dir);
      writeFileSync(path.join(dir, 'SKILL.md'), bytes, { flag: 'wx' });
    }
    mkdirSync(target, { recursive: true });
    for (const { name, dest, current, bytes } of changes) {
      directory(path.dirname(target));
      directory(target);
      if (current) {
        if (!readSkill(dest)?.equals(current)) throw new Error(`changed during delivery: ${dest}`);
        backup ??= mkdtempSync(path.join(state, 'backup-'));
        const saved = path.join(backup, name);
        move(dest, saved);
        undo.push(() => {
          if (stat(dest)) throw new Error(`restore blocked: ${dest}`);
          renameSync(saved, dest);
        });
      }
      if (stat(dest)) throw new Error(`unexpected destination: ${dest}`);
      const staged = path.join(pending, name);
      move(staged, dest);
      undo.push(() => {
        const published = readSkill(dest);
        if (!published) return;
        if (!published.equals(bytes)) throw new Error(`changed during rollback: ${dest}`);
        renameSync(dest, staged);
      });
    }
    verifyInstalled(target, plan);
    move(stagedReceipt, receipt); // commit ownership only after re-reading all five installed files
    return backup;
  } catch (error) {
    const failures = [];
    for (const restore of undo.reverse()) {
      try { restore(); } catch (e) { failures.push(e.message); }
    }
    if (failures.length) throw new Error(`${error.message}; rollback incomplete (${backup ?? state}): ${failures.join('; ')}`);
    throw error;
  } finally {
    rmSync(pending, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

export function deliverDsh({ releaseRoot, home = homedir(), mode, move = renameSync }) {
  const { version, entries } = readRelease(path.resolve(releaseRoot));
  const agents = path.resolve(home, '.agents');
  const target = path.join(agents, 'skills');
  const state = path.join(agents, 'omp-reviewer-kit-dsh');
  const receipt = path.join(state, 'installed.json');
  directory(home);
  if (mode === 'verify') {
    verifyInstalled(target, entries);
    return { version, target, plan: entries.map(({ name, hash }) => ({ name, hash, action: 'verified' })), count: 0 };
  }
  if (mode !== 'preview' && mode !== 'apply') throw new Error('expected preview, apply or verify');
  directory(agents, true);
  directory(target, true);
  directory(state, true);
  const previous = installedHashes(receipt);
  const plan = entries.map(entry => planSkill(entry, target, previous[entry.name]));
  const changes = plan.filter(item => item.action !== 'unchanged');
  let backup;
  if (mode === 'apply') {
    // A copied tree can match byte-for-byte without a receipt for its next upgrade.
    if (stat(path.join(state, 'pending'))) throw new Error(`active or interrupted delivery: inspect ${state} before applying`);
    const needsReceipt = plan.some(({ name, bytes }) => previous[name] !== fingerprint(bytes));
    if (changes.length || needsReceipt) backup = applyPlan({ target, state, receipt, plan, changes, move });
    else verifyInstalled(target, entries);
  }
  const summary = plan.map(({ name, action, hash }) => ({ name, action, hash }));
  return { version, target, plan: summary, count: changes.length, backup };
}

export function runDshCli(args) {
  const { values, tokens } = parseArgs({ args, tokens: true, options: {
    target: { type: 'string' }, 'release-root': { type: 'string' }, home: { type: 'string' },
    preview: { type: 'boolean' }, apply: { type: 'boolean' }, verify: { type: 'boolean' },
  } });
  const modes = ['preview', 'apply', 'verify'].filter(mode => values[mode]);
  if (values.target !== 'dsh' || !values['release-root'] || values.home === '' || modes.length !== 1
    || new Set(tokens.map(token => token.name)).size !== tokens.length) {
    throw new Error('usage: --target dsh --release-root <verified extraction> --preview|--apply|--verify [--home <profile>]');
  }
  const mode = modes[0];
  const result = deliverDsh({ releaseRoot: values['release-root'], home: values.home, mode });
  console.log(`DSH ${mode} ${result.version} - ${result.target}`);
  for (const { name, action, hash } of result.plan) console.log(`${action} ${name} sha256:${hash}`);
  if (result.backup) console.log(`backup: ${result.backup}`);
  console.log(mode === 'preview' ? `${result.count} planned` : `${result.count} changed, ${result.plan.length} verified`);
}
