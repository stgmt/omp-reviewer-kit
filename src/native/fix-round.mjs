// Only literal search results cross trees. No model output, stage or verdict enters this index.
import { createHash } from 'node:crypto';
import { diffBlockPaths } from '../domain/diff-identity.mjs';
import { factReceipt } from '../domain/review-journal.mjs';
import { POLICY_DIGEST } from '../domain/review-policy.mjs';
import { isGitOid, runStagedGit } from '../infra/git-index-identity.mjs';
import { StagedTree } from '../infra/staged-tree.mjs';
import { evidenceLineage } from '../application/evidence-lineage.mjs';

const hash = data => createHash('sha256').update(JSON.stringify(data)).digest('hex');
const MAX_SYMBOLS = 4;

// A bounded set of lexical leads, not a call graph. A lack of literal references is never
// evidence of dead code, a missing caller, or absence of a coverage obligation.
function leads(diff, paths) {
  const queries = new Map();
  for (const block of diff.toString('utf8').split(/^diff --git /m).slice(1)) {
    const { newPath: path } = diffBlockPaths(block.split('\n@@ ', 1)[0]);
    if (!paths.includes(path)) continue;
    for (const [, symbol] of block.matchAll(/^\+[ \t]*(?:export[ \t]+)?(?:async[ \t]+)?(?:function|func|def|class|const)[ \t]+([a-zA-Z_]\w{3,79})\b/gm)) {
      queries.set(`${path}\0${symbol}`, { path, symbol });
      if (queries.size > MAX_SYMBOLS) return [...queries.values()];
    }
  }
  return [...queries.values()];
}

function records(buffer) {
  const text = buffer.toString('utf8');
  if (!Buffer.from(text).equals(buffer) || (text && !text.endsWith('\0'))) throw new Error('incomplete paths');
  return text.split('\0').filter(Boolean);
}

async function inventory(repo, env, tree) {
  const files = new Map();
  let bytes = 0;
  for (const row of records(await runStagedGit(repo, env, ['ls-tree', '-r', '-l', '-z', tree], 1024 * 1024))) {
    const tab = row.indexOf('\t');
    const entry = row.slice(0, tab);
    const size = /^100(?:644|755) blob [0-9a-f]+ +(\d+)$/.exec(entry);
    if (tab < 0 || !size || files.size >= 4000 || (bytes += Number(size[1])) > 32 * 1024 * 1024) throw new Error('incomplete scope');
    files.set(row.slice(tab + 1), entry);
  }
  return files;
}

async function references(tree, { path, symbol }, delta) {
  // Include the declaration as a positive control even for a negative search. Never treat a
  // failed search as no hits. Literal paths cannot be interpreted as globs or exclusions.
  const restrict = delta ? [path, ...delta] : [];
  const output = await tree.run(['--literal-pathspecs', 'grep', '--no-textconv', '-a', '-F', '-l', '-z', '-e', symbol, tree.treeOid, '--', ...restrict], 128 * 1024);
  const hits = records(output).map(record => {
    if (!record.startsWith(tree.treeOid + ':')) throw new Error('unexpected search scope');
    return record.slice(tree.treeOid.length + 1);
  });
  if (!hits.includes(path)) throw new Error('missing source');
  return hits.filter(file => file !== path).sort();
}

function dependencies({ identity, headOid, baseTreeOid, context, config, receipts, evidenceIdentity }) {
  const { previous_run_id, ...intent } = context;
  return { policy: hash([POLICY_DIGEST, identity.repoIdentity, identity.kitVersion, identity.agentsDigest, config]),
    base: hash([headOid, baseTreeOid]), evidence: hash(evidenceIdentity), objections: hash(receipts), context: hash(intent) };
}

// The lineage proof is about two commits. Bind both of them to the frozen inputs
// before discounting a base/evidence change for literal searches only.
async function matchesBase({ repo, env }, head, tree, inputs) {
  if (!isGitOid(head) || !isGitOid(tree)) return false;
  const local = { ...env, GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '' };
  const git = (...args) => runStagedGit(repo, local, args, 128 * 1024);
  const base = (await git('rev-parse', '--verify', `${head}^{tree}`)).toString().trim();
  if (!isGitOid(base) || hash([head, base]) !== inputs.base) return false;
  const manifest = JSON.parse(await git('cat-file', 'blob', `${base}:evidence/manifest.json`));
  if (inputs.evidence !== hash(`valid:${manifest.sha256}:${JSON.stringify(manifest)}`)) return false;
  const evidence = id => git('ls-tree', '-z', id, '--', 'evidence');
  return (await evidence(base)).equals(await evidence(tree));
}

async function checkPrior(input, inputs) {
  const { previous, identity, context, headOid } = input;
  if (!previous) return 'first_round';
  if (!headOid) return 'base_changed';
  if (previous.repoIdentity !== identity.repoIdentity || previous.taskId !== context.task_id) return 'scope_mismatch';
  if (previous.verdict !== 'BLOCK' || previous.verdictClass !== 'FINDINGS' || !previous.blockers?.length
      || previous.notChecked?.length !== 0 || previous.unresolved?.length !== 0) return 'prior_incomplete';
  const prior = previous.fixRound;
  if (!isGitOid(previous.treeOid) || !prior?.receipt || !Array.isArray(prior.facts) || !Array.isArray(prior.paths)
    || prior.receipt !== factReceipt({ treeOid: previous.treeOid, paths: prior.paths, inputs: prior.inputs, facts: prior.facts })) return 'missing_proof';
  const moved = previous.headOid !== headOid;
  for (const field of Object.keys(inputs)) {
    if (moved && (field === 'base' || field === 'evidence')) continue;
    if (inputs[field] !== prior.inputs?.[field]) return field + '_changed';
  }
  if (!moved) return 0;
  const bridge = await evidenceLineage({ repo: input.repo, env: input.env, fromHead: previous.headOid, toHead: headOid });
  if (!bridge.ok || !await matchesBase(input, previous.headOid, previous.treeOid, prior.inputs)
    || !await matchesBase(input, headOid, input.treeOid, inputs)) return 'base_changed';
  return bridge.commits;
}

export async function planFixRound(input) {
  const { repo, env, previous, context, treeOid, changedPaths: paths, diff } = input;
  if (!context?.task_id) return undefined;
  const inputs = dependencies(input);
  const previousTreeOid = previous?.taskId === context.task_id && previous.repoIdentity === input.identity.repoIdentity && isGitOid(previous.treeOid) ? previous.treeOid : null;
  const full = reason => ({ mode: 'full', previousTreeOid, changedPaths: paths, newPaths: [], removedPaths: [], facts: [], reusedFacts: [], invalidations: [{ reason }] });
  try {
    const priorCheck = await checkPrior(input, inputs);
    const reason = typeof priorCheck === 'string' ? priorCheck : null;
    const plan = reason ? full(reason) : { mode: 'differential', previousTreeOid: previous.treeOid,
      ...(priorCheck ? { evidenceCommits: priorCheck } : {}),
      newPaths: paths.filter(file => !previous.fixRound.paths.includes(file)),
      removedPaths: previous.fixRound.paths.filter(file => !paths.includes(file)), invalidations: [], facts: [], reusedFacts: [] };
    const queries = leads(diff, paths);
    if (queries.length > MAX_SYMBOLS) {
      queries.length = MAX_SYMBOLS;
      plan.invalidations.push({ reason: 'query_limit' });
    }
    if (!queries.length) plan.invalidations.push({ reason: 'no_literal_queries' });
    if (!isGitOid(treeOid)) return full('missing_tree');
    const current = queries.length || !reason ? await inventory(repo, env, treeOid) : null;
    if (!reason) {
      const old = await inventory(repo, env, previous.treeOid);
      plan.changedPaths = [...new Set([...current.keys(), ...old.keys()])].filter(file => old.get(file) !== current.get(file));
    }
    // Logical search scopes per symbol, not physical IO or estimates of model cost.
    plan.search = { fullPaths: queries.length ? current.size * queries.length : 0, searchedPaths: 0 };
    const prior = reason ? [] : previous.fixRound.facts;
    const delta = plan.changedPaths.filter(file => current?.has(file));
    for (const fact of prior) {
      if (!queries.some(q => q.symbol === fact.symbol && q.path === fact.path)) plan.invalidations.push({ path: fact.path, reason: 'query_removed' });
    }
    for (const query of queries) {
      const old = prior.find(f => f.path === query.path && f.symbol === query.symbol);
      const touched = file => plan.changedPaths.includes(file);
      const stale = !old ? 'new_query' : touched(query.path) ? 'source_changed' : old.references.some(touched) ? 'consumer_changed' : null;
      const hits = await references(StagedTree.from(input), query, stale ? null : delta);
      plan.search.searchedPaths += stale ? current.size : delta.length + 1;
      if (!stale && !hits.length) {
        plan.facts.push(old);
        plan.reusedFacts.push(old);
      } else {
        if (!reason) plan.invalidations.push({ path: query.path, reason: stale ?? (old.references.length ? 'search_changed' : 'negative_search_changed') });
        const refs = stale ? hits : [...old.references, ...hits].sort();
        if (refs.length <= 24) plan.facts.push({ ...query, references: refs });
        else plan.invalidations.push({ path: query.path, reason: 'too_many_matches' });
      }
    }
    return { ...plan, paths, inputs, receipt: factReceipt({ treeOid, paths, inputs, facts: plan.facts }) };
  } catch {
    // Missing trees, unsupported entries, truncated searches and resource limits cost reuse, never coverage.
    return full('dependency_scan_incomplete');
  }
}

const words = text => text.match(/[\p{L}\p{N}_]+/gu) ?? [];

async function readLine({ repo, env }, tree, { file_path, line_start }) {
  if (!Number.isSafeInteger(line_start) || line_start < 1) return undefined;
  const bytes = await runStagedGit(repo, env, ['cat-file', 'blob', `${tree}:${file_path}`], 1024 * 1024);
  const text = bytes.toString('utf8');
  return !text.includes('\0') && Buffer.from(text).equals(bytes) ? text.split(/\r?\n/)[line_start - 1] : undefined;
}

// A verifier must explain *why* the earlier version already exhibited this defect. Matching
// line numbers, matching bytes alone or an unsolicited status from a model prove no origin.
async function verifyWitness(input, item) {
  const witness = item.previous_witness;
  if (!witness || item.introduced_by_fix_of || witness.path !== item.file_path || witness.line !== item.line_start
      || !Number.isSafeInteger(witness.line) || witness.line < 1 || typeof witness.quote !== 'string'
      || !witness.quote.trim() || /[\r\n\0]/.test(witness.quote) || typeof witness.reason !== 'string') return false;
  const { quote, reason } = witness;
  if ([item.title, item.observed_behavior, item.impact, item.trigger_scenario].some(value => value && reason.trim() === String(value).trim())) return false;
  const tokens = new Set(words(reason));
  const quoted = new Set(words(quote));
  const shared = [...quoted].some(token => token.length >= 3 && !/^(?:return|const|function|var|let|true|false|null|undefined|export)$/.test(token) && tokens.has(token));
  if ((!shared && !(quoted.size && reason.includes(quote) && quote.trim().length >= 8))
    || [...tokens].filter(word => !quoted.has(word)).length < 3) return false;
  const current = await readLine(input, input.treeOid, item);
  return current?.includes(quote) && current === await readLine(input, input.fixRound.previousTreeOid, item);
}

// Attribution explains a confirmed blocker. It cannot clear, add or re-prioritize one.
export async function attributeFindings(input) {
  const { confirmed = [], fixRound } = input;
  const result = new Map();
  if (fixRound?.mode !== 'differential') return result;
  for (const entry of confirmed) {
    const { item } = entry;
    if (entry.rule !== 'finding' || !item.file_path || !fixRound.paths.includes(item.file_path) || item.introduced_by_fix_of) continue;
    try {
      if (fixRound.newPaths.includes(item.file_path)) {
        if (!item.previous_witness && fixRound.changedPaths.includes(item.file_path) && (await readLine(input, input.treeOid, item))?.trim()) {
          result.set(entry, { status: 'new_scope' });
        }
      } else if (await verifyWitness(input, item)) {
        const { path, line, quote, reason } = item.previous_witness;
        result.set(entry, { status: 'missed_previous_round', witness: { path, line, quote, reason } });
      }
    } catch { /* Missing objects and oversized blobs leave origin unknown. */ }
  }
  return result;
}
