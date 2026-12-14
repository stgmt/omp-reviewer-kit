// Given/When/Then over the host's exit mapping and the saved report. The review step is the injected
// seam (its stages are covered by native-review and by the live hook case); the report is written by
// the real writer into a temporary folder, never into the user's Documents.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { spawnSync } from 'node:child_process';
import { main, interruptOnSignals } from '../src/native/native-host.mjs';
import { readRunRecords } from '../src/infra/review-run-store.mjs';

const DIFF_HASH = 'ab'.repeat(32);

// One fixture environment for every host case: a new directory is added here,
// not in each test body, so a case can never silently point at the default store.
const reviewEnv = (reports, runs, extra = {}) => ({
  OMP_REVIEW_KIT_REPORTS_DIR: reports, OMP_REVIEW_KIT_RUNS_DIR: runs, ...extra,
});

function sink() {
  const written = [];
  return { write: text => written.push(text), text: () => written.join('') };
}

function reviewed({ pass, reasons = [], notes = [], text, blockKind, verdictClass, evidenceReconciliation = null, journal = null, stageFailures = null, pathBytes = [], mirrors = [], unreviewedPaths = [], fallback = { applied: true, requested: 'requested-model', chainLength: 5, error: null } }) {
  const marker = typeof text === 'string' && /^REVIEW_RESULT=(?:PASS|BLOCK)$/m.test(text) ? (pass ? 'PASS' : 'BLOCK') : null;
  const kind = pass ? null : (blockKind ?? 'finding');
  const derivedClass = verdictClass ?? (pass ? 'PASS' : kind === 'evidence' ? 'EVIDENCE_GAP' : ['finding', 'coverage', 'maintainability'].includes(kind) ? 'FINDINGS' : 'PROCEDURAL');
  return {
    staged: true,
    diffHash: DIFF_HASH,
    profile: 'full',
    lanes: ['correctness'],
    changedPaths: ['src/a.mjs'],
    provenance: { role: 'task', model: 'resolved-model' },
    fallback,
    stages: [{ agent: 'review-context-scout', exitCode: 0, aborted: false, structuredStatus: 'valid', role: 'task', model: 'resolved-model' }],
    text,
    verdict: { pass, verdict: pass ? 'PASS' : 'BLOCK', reasons, notes, blockKind: kind, markerVerdict: marker, verdictClass: derivedClass },
    evidenceReconciliation,
    journal,
    stageFailures,
    pathBytes,
    mirrors,
    unreviewedPaths,
  };
}

async function withTempDirs(run) {
  const base = await mkdtemp(path.join(tmpdir(), 'native-host-test-'));
  const repo = path.join(base, 'repo');
  const reports = path.join(base, 'reports');
  const runs = path.join(base, 'runs');
  try {
    await run({ repo, reports, runs });
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}

test('Given nothing is staged, When the host runs, Then it skips the review and exits 0', async () => {
  await withTempDirs(async ({ repo, reports, runs }) => {
    const stderr = sink();
    const code = await main([repo], {
      env: reviewEnv(reports, runs),
      stderr,
      stdout: sink(),
      runReview: async () => ({ staged: false }),
    });
    assert.equal(code, 0);
    assert.match(stderr.text(), /^review: SKIPPED \(no staged changes\)$/m);
  });
});

test('Given the review passes, When the host runs, Then it prints the report, names the saved report and exits 0', async () => {
  await withTempDirs(async ({ repo, reports, runs }) => {
    const stderr = sink();
    const stdout = sink();
    const code = await main([repo], {
      env: reviewEnv(reports, runs),
      stderr,
      stdout,
      runReview: async () => reviewed({ pass: true, text: '## Review\n\nREVIEW_RESULT=PASS' }),
    });
    assert.equal(code, 0);
    assert.match(stdout.text(), /^REVIEW_RESULT=PASS$/m);
    assert.match(stderr.text(), /^review: PASS$/m);
    assert.match(stderr.text(), /^review: next - this commit continues; no action needed$/m);
    const reportPath = stderr.text().match(/^review: report (.+)$/m)?.[1];
    assert.ok(reportPath, 'the host names the saved report');
    assert.equal(path.dirname(path.dirname(reportPath)), reports, 'the report lies under the reports folder');
  });
});

test('Given the review blocks, When the host runs, Then it exits 1 and names every reason', async () => {
  await withTempDirs(async ({ repo, reports, runs }) => {
    const stderr = sink();
    const code = await main([repo], {
      env: reviewEnv(reports, runs),
      stderr,
      stdout: sink(),
      runReview: async () => reviewed({
        pass: false,
        reasons: ['reviewer verdict BLOCK', 'no completed stage evidence for review-finding-verifier'],
        text: '## Review\n\nREVIEW_RESULT=BLOCK',
      }),
    });
    assert.equal(code, 1);
    assert.match(stderr.text(), /^review: BLOCK \[FINDINGS\] \(reviewer verdict BLOCK; no completed stage evidence for review-finding-verifier\)$/m);
    assert.match(stderr.text(), /^review: next - fix and test the confirmed findings, or dispute by id with evidence; do not retry an unchanged BLOCK$/m);
  });
});

test('Given mirror groups and unreviewed paths, When the host runs, Then the report header names the largest paths, the mirrors and what the scout did not review', async () => {
  await withTempDirs(async ({ repo, reports, runs }) => {
    const stderr = sink();
    const code = await main([repo], {
      env: reviewEnv(reports, runs),
      stderr,
      stdout: sink(),
      runReview: async () => reviewed({
        pass: true,
        text: '## Review\n\nREVIEW_RESULT=PASS',
        pathBytes: [
          { path: 'src/a.mjs', bytes: 2048 },
          { path: 'dist/a.mjs', bytes: 2048 },
          { path: 'docs/big.html', bytes: 1_800_000 },
        ],
        mirrors: [{ sha256: 'x'.repeat(64), canonical: 'src/a.mjs', copies: ['dist/a.mjs'] }],
        unreviewedPaths: ['docs/big.html'],
      }),
    });
    assert.equal(code, 0, stderr.text());
    const reportPath = stderr.text().match(/^review: report (.+)$/m)?.[1];
    assert.ok(reportPath);
    const body = await readFile(reportPath, 'utf8');
    assert.match(body, /^- Largest staged paths: docs\/big\.html \(1\.8 MB\), /m);
    assert.match(body, /^- Synchronized mirrors: 1 group\(s\), 1 cop\(ies\) of src\/a\.mjs$/m);
    assert.match(body, /^- Paths the scout did not review: docs\/big\.html$/m);
  });
});

test('Given an evidence block, When the host runs, Then it names the unproven checks and the evidence-first next step instead of the generic fix line', async () => {
  await withTempDirs(async ({ repo, reports, runs }) => {
    const stderr = sink();
    const code = await main([repo], {
      env: reviewEnv(reports, runs),
      stderr,
      stdout: sink(),
      runReview: async () => reviewed({
        pass: false,
        reasons: ['evidence not proven: E3'],
        blockKind: 'evidence',
        evidenceReconciliation: {
          status: 'not_proven',
          reason: 'records do not cover the repeated seed',
          checks: [{ id: 'E3', record: 'records.md: seed row', test_path: 'provision_test.go', test_line: 412, expected: 'second seed keeps the row', observed: 'no row', verdict: 'not_proven', reason: 'no measured row for the repeated seed', missing_fields: ['seed.secondRow'], assertion: 'assert seed row survives re-seed' }],
        },
        text: '## Review\n\nREVIEW_RESULT=BLOCK',
      }),
    });
    assert.equal(code, 1);
    assert.match(stderr.text(), /^review: evidence E3 not proven; test provision_test\.go:412 - no measured row for the repeated seed; missing: seed\.secondRow; assertion: assert seed row survives re-seed$/m);
    assert.match(stderr.text(), /^review: next - evidence first:.*commit ONLY evidence\/manifest\.json and the records file first/m);
    assert.match(stderr.text(), /BEFORE the merge commit/);
    assert.doesNotMatch(stderr.text(), /^review: next - fix the confirmed findings/m);
  });
});

test('Given many checks sharing one cause, When the host prints them, Then the cause appears once with its ids instead of a wall of lines', async () => {
  await withTempDirs(async ({ repo, reports, runs }) => {
    const stderr = sink();
    const checks = Array.from({ length: 5 }, (_, index) => ({
      id: `E${index + 1}`, test_path: `tests/t${index + 1}.test.mjs`, test_line: index + 3,
      verdict: 'not_proven', reason: 'missing or incompatible base section, scenario, field, unit or behavior',
      missing_fields: ['writes'],
    }));
    const code = await main([repo], {
      env: reviewEnv(reports, runs),
      stderr,
      stdout: sink(),
      runReview: async () => reviewed({
        pass: false, reasons: ['evidence not proven: E1, E2, E3, E4, E5'], blockKind: 'evidence',
        evidenceReconciliation: { status: 'not_proven', reason: 'records do not cover the staged tests', checks },
        text: '## Review\n\nREVIEW_RESULT=BLOCK',
      }),
    });
    assert.equal(code, 1);
    const text = stderr.text();
    assert.match(text, /^review: evidence 5 check\(s\) not proven - missing or incompatible base section, scenario, field, unit or behavior; missing: writes; ids: E1, E2, E3, E4, E5; tests: 5$/m);
    assert.equal((text.match(/missing or incompatible base section/gu) ?? []).length, 1, 'one line per shared cause');
    assert.doesNotMatch(text, /^review: evidence E\d+ not proven/m);
  });
});

test('Given a check whose missing_fields is not an array, When the host prints it, Then the real verdict and line survive instead of a host error', async () => {
  await withTempDirs(async ({ repo, reports, runs }) => {
    const stderr = sink();
    const code = await main([repo], {
      env: reviewEnv(reports, runs),
      stderr,
      stdout: sink(),
      runReview: async () => reviewed({
        pass: false, reasons: ['evidence not proven: E1'], blockKind: 'evidence',
        evidenceReconciliation: { status: 'not_proven', reason: 'malformed answer', checks: [
          { id: 'E1', test_path: 'a.test.mjs', verdict: 'not_proven', reason: 'no row', missing_fields: 'writes' },
        ] },
        text: '## Review\n\nREVIEW_RESULT=BLOCK',
      }),
    });
    assert.equal(code, 1);
    assert.doesNotMatch(stderr.text(), /host error/u);
    assert.match(stderr.text(), /^review: evidence E1 not proven; test a\.test\.mjs - no row$/m);
  });
});

test('Given an infrastructure block, When the host runs, Then it names the failed stage, its provider error and the attempted models instead of the generic fix line', async () => {
  await withTempDirs(async ({ repo, reports, runs }) => {
    const stderr = sink();
    const code = await main([repo], {
      env: reviewEnv(reports, runs),
      stderr,
      stdout: sink(),
      runReview: async () => reviewed({
        pass: false,
        reasons: ['reviewer task exit 1', 'no completed stage evidence for review-finding-verifier'],
        blockKind: 'infrastructure',
        fallback: { applied: false, requested: 'opencode-2/deepseek-v4.1-flash:low', chainLength: 5, error: '429 OpenCode Go usage limit reached (monthly, resets in 6d 10h)' },
        stageFailures: [{ agent: 'review-finding-verifier', providerError: '429 OpenCode Go usage limit reached (monthly, resets in 6d 10h)', attemptedModels: ['opencode-2/deepseek-v4.1-flash'], fallbackChainLength: 5 }],
        text: '## Review\n\nREVIEW_RESULT=BLOCK',
      }),
    });
    assert.equal(code, 1);
    assert.ok(stderr.text().includes('review: stage review-finding-verifier failed: 429 OpenCode Go usage limit reached (monthly, resets in 6d 10h); attempted opencode-2/deepseek-v4.1-flash; fallback chain 5, attempted 1 model(s)'), stderr.text());
    assert.ok(stderr.text().includes('review: reviewer failed: 429 OpenCode Go usage limit reached (monthly, resets in 6d 10h); requested opencode-2/deepseek-v4.1-flash:low; fallback chain 5, applied=false'), stderr.text());
    assert.match(stderr.text(), /^review: BLOCK \[PROCEDURAL\] \(reviewer task exit 1; no completed stage evidence for review-finding-verifier\)$/m);
    assert.match(stderr.text(), /^review: next - resume unfinished checks after correcting the procedural failure; other blockers still apply/m);
    assert.doesNotMatch(stderr.text(), /^review: next - fix the confirmed findings/m);
  });
});

test('Given a verdict replayed from the journal, When the host runs, Then it says so next to the verdict line', async () => {
  await withTempDirs(async ({ repo, reports, runs }) => {
    const stderr = sink();
    const code = await main([repo], {
      env: reviewEnv(reports, runs),
      stderr,
      stdout: sink(),
      runReview: async () => reviewed({ pass: true, text: '## Review\n\nREVIEW_RESULT=PASS', journal: { hit: true, finishedAt: '2026-12-11T15:52:17.000Z' } }),
    });
    assert.equal(code, 0);
    assert.match(stderr.text(), /^review: journal replay \(verdict stored 2026-12-11T15:52:17\.000Z; unchanged inputs reuse the decision\)$/m);
  });
});

test('Given the native host as a process, When it stops without prepared context, Then it exits promptly instead of lingering', async () => {
  await withTempDirs(async ({ repo, reports, runs }) => {
    const run = spawnSync('bun', [path.join(import.meta.dirname, '..', 'src', 'native', 'native-host.mjs'), repo], {
      encoding: 'utf8',
      timeout: 20000,
      windowsHide: true,
      env: { ...process.env, ...reviewEnv(reports, runs) },
    });
    assert.equal(run.error, undefined);
    assert.equal(run.status, 1);
    assert.match(`${run.stdout}${run.stderr}`, /CONTEXT_CHANGED|Invalid prepared commit context/);
  });
});
test('Given a passing review with no reasons, When the host saves the report, Then the report carries the diff hash, the reviewer text and "none" for the reasons, outside the repository', async () => {
  await withTempDirs(async ({ repo, reports, runs }) => {
    const stderr = sink();
    await main([repo], {
      env: reviewEnv(reports, runs),
      stderr,
      stdout: sink(),
      runReview: async () => reviewed({ pass: true, text: '## Review\n\nREVIEW_RESULT=PASS' }),
    });
    const reportPath = stderr.text().match(/^review: report (.+)$/m)[1];
    assert.match(path.basename(reportPath), /-abababababab\.md$/, 'the file name carries the first 12 characters of the diff hash');
    assert.ok(path.relative(repo, reportPath).startsWith('..'), 'the report is never written inside the repository');
    const body = await readFile(reportPath, 'utf8');
    assert.match(body, /^# reviewer-kit review: PASS$/m);
    assert.ok(body.includes(`- Diff SHA-256: ${DIFF_HASH}`));
    assert.match(body, /^## Verdict reasons\n\n- none$/m);
    assert.ok(body.includes('## Reviewer report\n\n## Review\n\nREVIEW_RESULT=PASS'));
  });
});

test('Given the reviewer fell back to another model, When the host saves the report, Then it records the applied fallback, the candidate count and the requested selector', async () => {
  await withTempDirs(async ({ repo, reports, runs }) => {
    const stderr = sink();
    await main([repo], {
      env: reviewEnv(reports, runs),
      stderr,
      stdout: sink(),
      runReview: async () => reviewed({ pass: true, text: '## Review\n\nREVIEW_RESULT=PASS' }),
    });
    const reportPath = stderr.text().match(/^review: report (.+)$/m)[1];
    const body = await readFile(reportPath, 'utf8');
    assert.match(body, /^- Reviewer fallback: applied \(requested requested-model\)$/m);
    assert.match(body, /^- Reviewer fallback candidates: 5$/m);
    assert.doesNotMatch(body, /Reviewer provider error/);
    assert.match(stderr.text(), /^review: reviewer fallback=applied candidates=5$/m);
  });
});

test('Given the reviewer never left its requested model and the task ended on a provider error, When the host saves the report, Then it records the reason, the candidate count and the error', async () => {
  await withTempDirs(async ({ repo, reports, runs }) => {
    const stderr = sink();
    const code = await main([repo], {
      env: reviewEnv(reports, runs),
      stderr,
      stdout: sink(),
      runReview: async () => reviewed({
        pass: false,
        reasons: ['reviewer task exit 1'],
        text: '',
        fallback: { applied: false, requested: 'anthropic/claude-haiku-5-5:medium', chainLength: 6, error: '403 permission_error: OAuth authentication is currently not allowed for this organization.' },
      }),
    });
    assert.equal(code, 1);
    const reportPath = stderr.text().match(/^review: report (.+)$/m)[1];
    const body = await readFile(reportPath, 'utf8');
    assert.match(body, /^- Reviewer fallback: not applied \(requested anthropic\/claude-haiku-5-5:medium\)$/m);
    assert.match(body, /^- Reviewer fallback candidates: 6$/m);
    assert.match(body, /^- Reviewer provider error \(review fatal; no verdict produced\): 403 permission_error: OAuth authentication is currently not allowed for this organization\.$/m);
    assert.match(stderr.text(), /^review: reviewer fallback=not-applied candidates=6$/m);
  });
});

test('Given the reviewer fell back after a provider error and still produced a verdict, When the report is saved, Then the error is scoped to the requested model, not the review', async () => {
  await withTempDirs(async ({ repo, reports, runs }) => {
    const stderr = sink();
    const code = await main([repo], {
      env: reviewEnv(reports, runs),
      stderr,
      stdout: sink(),
      runReview: async () => reviewed({
        pass: true,
        text: '## Review\n\nREVIEW_RESULT=PASS',
        fallback: { applied: true, requested: 'ripple-deepseek/deepseek-v4.1-flash:low', chainLength: 5, error: '403 The OpenCode Go subscription for this API key\'s workspace has ended.' },
      }),
    });
    assert.equal(code, 0);
    const reportPath = stderr.text().match(/^review: report (.+)$/m)[1];
    const body = await readFile(reportPath, 'utf8');
    assert.match(body, /^- Requested model error \(recovered; fallback produced the verdict\): 403 /m);
    assert.match(body, /^# reviewer-kit review: PASS$/m);
  });
});

test('Given a recovered 429 and a real finding, When the fallback issues BLOCK, Then the author is not told the reviewer failed', async () => {
  await withTempDirs(async ({ repo, reports, runs }) => {
    const stderr = sink();
    const code = await main([repo], {
      env: reviewEnv(reports, runs), stderr, stdout: sink(),
      runReview: async () => reviewed({ pass: false, text: 'REVIEW_RESULT=BLOCK', reasons: ['reviewer verdict BLOCK'],
        fallback: { applied: true, requested: 'first', chainLength: 6, error: '429 quota exceeded' } }),
    });
    assert.equal(code, 1);
    assert.doesNotMatch(stderr.text(), /reviewer failed/);
    assert.match(stderr.text(), /recovered.*429 quota exceeded/);
    assert.match(stderr.text(), /BLOCK \[FINDINGS\]/);
  });
});

test('Given a BLOCK, When the host saves the report, Then the header says which kind of block it is', async () => {
  await withTempDirs(async ({ repo, reports, runs }) => {
    const stderr = sink();
    await main([repo], {
      env: reviewEnv(reports, runs),
      stderr,
      stdout: sink(),
      runReview: async () => reviewed({ pass: false, reasons: ['reviewer verdict BLOCK'], text: '## Review\n\nREVIEW_RESULT=BLOCK' }),
    });
    const reportPath = stderr.text().match(/^review: report (.+)$/m)[1];
    const body = await readFile(reportPath, 'utf8');
    assert.match(body, /^- Block kind: finding$/m);
  });
});

test('Given the reviewer passes but the evidence gate blocks, When the host saves the report, Then it separates the two decisions', async () => {
  await withTempDirs(async ({ repo, reports, runs }) => {
    const stderr = sink();
    const reasons = ['evidence E1 test path missing from the snapshot: unchanged.test.mjs'];
    const code = await main([repo], {
      env: reviewEnv(reports, runs),
      stderr,
      stdout: sink(),
      runReview: async () => ({
        ...reviewed({ pass: false, reasons, text: '## Review\n\nREVIEW_RESULT=PASS' }),
        verdict: { pass: false, verdict: 'BLOCK', reasons, notes: [], blockKind: 'evidence', markerVerdict: 'PASS' },
      }),
    });
    assert.equal(code, 1);
    const reportPath = stderr.text().match(/^review: report (.+)$/m)[1];
    const body = await readFile(reportPath, 'utf8');
    assert.match(body, /^# reviewer-kit review: BLOCK$/m);
    assert.match(body, /^- Reviewer result: PASS; host decision: BLOCK \(evidence gate\)$/m);
  });
});

test('Given an unprobed environment claim in the report, When the host saves it, Then the claim is recorded as unknown', async () => {
  await withTempDirs(async ({ repo, reports, runs }) => {
    const stderr = sink();
    await main([repo], {
      env: reviewEnv(reports, runs),
      stderr,
      stdout: sink(),
      runReview: async () => reviewed({
        pass: true,
        text: '### Notes\n\nThe provider opencode-go is down; no probe was run.\n\nREVIEW_RESULT=PASS',
      }),
    });
    const reportPath = stderr.text().match(/^review: report (.+)$/m)[1];
    const body = await readFile(reportPath, 'utf8');
    assert.match(body, /^## Environment claims$/m);
    assert.match(body, /^- unknown - environment claim without probe: The provider opencode-go is down/m);
  });
});

test('Given a review result with no fallback evidence, When the host saves the report, Then the report says unknown instead of claiming a fallback ran', async () => {
  await withTempDirs(async ({ repo, reports, runs }) => {
    const stderr = sink();
    const result = reviewed({ pass: true, text: '## Review\n\nREVIEW_RESULT=PASS' });
    delete result.fallback;
    await main([repo], {
      env: reviewEnv(reports, runs),
      stderr,
      stdout: sink(),
      runReview: async () => result,
    });
    const reportPath = stderr.text().match(/^review: report (.+)$/m)[1];
    const body = await readFile(reportPath, 'utf8');
    assert.match(body, /^- Reviewer fallback: unknown$/m);
    assert.match(stderr.text(), /^review: reviewer fallback=not-applied candidates=unknown$/m);
  });
});

function timed(result) {
  return {
    ...result,
    runSummary: {
      startedAt: '2026-11-01T09:12:33.120Z',
      finishedAt: '2026-11-01T09:16:45.460Z',
      durationMs: 252340,
      reviewer: { durationMs: 251000, tokens: 410000, requests: 38, contextTokens: 90000, sessionFile: 'C:\\sessions\\Review.jsonl', fallbackApplied: true },
      timings: { snapshotMs: 1200, nativeTaskMs: 251000, verdictMs: 40 },
    },
  };
}

test('Given a passing review, When the host finishes, Then one run record lies outside the repository with the verdict, the duration and the stage timings, and no reviewer text', async () => {
  await withTempDirs(async ({ repo, reports, runs }) => {
    const stderr = sink();
    const result = timed(reviewed({ pass: true, text: '## Review\n\nSECRET-REPORT-BODY\n\nREVIEW_RESULT=PASS' }));
    result.stages = [
      { agent: 'review-context-scout', exitCode: 0, aborted: false, structuredStatus: 'valid', role: 'task', model: 'resolved-model', durationMs: 62000, tokens: 18000, requests: 12, counts: { behaviors: 5 } },
      { agent: 'review-risk-hunter', exitCode: 0, aborted: false, structuredStatus: 'valid', role: 'task', model: 'resolved-model', durationMs: 130000, tokens: 61000, requests: 19, counts: { candidates: 1, coverage_gaps: 3 } },
    ];
    const code = await main([repo], {
      env: reviewEnv(reports, runs),
      stderr,
      stdout: sink(),
      runReview: async () => result,
    });
    assert.equal(code, 0);
    const files = (await readdir(runs)).filter(name => name.endsWith('.json'));
    assert.equal(files.length, 1, 'exactly one record per run');
    const raw = await readFile(path.join(runs, files[0]), 'utf8');
    const record = JSON.parse(raw);
    assert.equal(record.schema, 'review-run-record@2');
    assert.equal(record.state, 'passed');
    assert.equal(record.verdict, 'PASS');
    assert.equal(typeof record.durationMs, 'number', 'the host measures the wall clock of its own run');
    assert.equal(record.timings.nativeTaskMs, 251000);
    assert.equal(record.repoRoot, path.resolve(repo));
    assert.equal(record.stages.length, 2);
    assert.equal(record.stages[1].durationMs, 130000);
    assert.deepEqual(record.stages[1].counts, { candidates: 1, coverage_gaps: 3 });
    assert.ok(record.reportPath.endsWith('.md'));
    assert.ok(!raw.includes('SECRET-REPORT-BODY'), 'the reviewer report is never copied into the record');
    assert.ok(path.relative(repo, path.join(runs, files[0])).startsWith('..'), 'the record is never written inside the repository');
    assert.match(stderr.text(), /^review: run \S+ passed \S+$/m);
  });
});

test('Given nothing is staged, When the host finishes, Then the record says skipped instead of claiming a review ran', async () => {
  await withTempDirs(async ({ repo, reports, runs }) => {
    const code = await main([repo], {
      env: reviewEnv(reports, runs),
      stderr: sink(),
      stdout: sink(),
      runReview: async () => ({ staged: false, runSummary: { timings: { snapshotMs: 12 }, durationMs: 14 } }),
    });
    assert.equal(code, 0);
    const files = (await readdir(runs)).filter(name => name.endsWith('.json'));
    assert.equal(files.length, 1);
    const record = JSON.parse(await readFile(path.join(runs, files[0]), 'utf8'));
    assert.equal(record.state, 'skipped');
    assert.equal(record.verdict, null);
    assert.equal(record.timings.snapshotMs, 12);
  });
});

test('Given the reviewer reports stage progress, When the host runs, Then each stage transition is logged once and PROGRESS=0 silences the stage lines but not the summary', async () => {
  await withTempDirs(async ({ repo, reports, runs }) => {
    const progress = onEvent => {
      onEvent({ agent: 'review-context-scout', status: 'running', lane: null });
      onEvent({ agent: 'review-context-scout', status: 'running', lane: null });
      onEvent({ agent: 'review-context-scout', status: 'completed', lane: null, durationMs: 62_000, tokens: 18_000, requests: 12 });
      onEvent({ agent: 'review-context-scout', status: 'completed', lane: null, durationMs: 62_000, tokens: 18_000, requests: 12 });
    };
    const loud = sink();
    const loudCode = await main([repo], {
      env: reviewEnv(reports, runs),
      stderr: loud,
      stdout: sink(),
      runReview: async ({ onEvent }) => {
        progress(onEvent);
        return timed(reviewed({ pass: true, text: '## Review\n\nREVIEW_RESULT=PASS' }));
      },
    });
    assert.equal(loudCode, 0);
    const loudLines = loud.text().split('\n');
    assert.equal(loudLines.filter(line => line === 'review: stage review-context-scout running').length, 1);
    assert.equal(loudLines.filter(line => line === 'review: stage review-context-scout completed (1m02s, 18k tok, 12 req)').length, 1);

    const quiet = sink();
    const quietCode = await main([repo], {
      env: reviewEnv(reports, runs, { OMP_REVIEW_KIT_PROGRESS: '0' }),
      stderr: quiet,
      stdout: sink(),
      runReview: async ({ onEvent }) => {
        progress(onEvent);
        return timed(reviewed({ pass: true, text: '## Review\n\nREVIEW_RESULT=PASS' }));
      },
    });
    assert.equal(quietCode, 0);
    assert.doesNotMatch(quiet.text(), /^review: stage review-context-scout (running|completed \(1m02s)/m);
    assert.match(quiet.text(), /^review: run \S+ passed \S+$/m);
  });
});

test('Given the run recorder throws on every call, When the review passes, Then the verdict and the exit code are unchanged', async () => {
  await withTempDirs(async ({ repo, reports }) => {
    const stderr = sink();
    const boom = () => {
      throw new Error('record sink exploded');
    };
    const recorder = {
      runId: 'broken-recorder',
      get record() {
        throw new Error('record read exploded');
      },
      get writeFailure() {
        throw new Error('failure read exploded');
      },
      start: async () => boom(),
      event: async () => boom(),
      complete: async () => boom(),
      fail: async () => boom(),
    };
    const code = await main([repo], {
      env: { OMP_REVIEW_KIT_REPORTS_DIR: reports },
      stderr,
      stdout: sink(),
      recorder,
      runReview: async () => timed(reviewed({ pass: true, text: '## Review\n\nREVIEW_RESULT=PASS' })),
    });
    assert.equal(code, 0);
    assert.match(stderr.text(), /^review: PASS$/m);
    assert.match(stderr.text(), /^review: run record unavailable$/m);
  });
});

test('Given the review throws, When the host runs, Then the run is recorded as failed, the error is named and the exit code is 1', async () => {
  await withTempDirs(async ({ repo, reports, runs }) => {
    const stderr = sink();
    const code = await main([repo], {
      env: reviewEnv(reports, runs),
      stderr,
      stdout: sink(),
      runReview: async () => {
        throw new Error('snapshot exploded');
      },
    });
    assert.equal(code, 1);
    assert.match(stderr.text(), /^review: BLOCK \[PROCEDURAL\] \(host error: snapshot exploded\)$/m);
    assert.match(stderr.text(), /^review: run \S+ failed \S+$/m);
    const records = await readRunRecords({ dir: runs });
    assert.equal(records.length, 1);
    assert.equal(records[0].state, 'failed');
    assert.equal(records[0].verdict, 'FAILED');
    assert.deepEqual(records[0].reasons, ['snapshot exploded']);
  });
});

test('Given the review passes, When the host runs, Then the report carries the run table with one row per stage', async () => {
  await withTempDirs(async ({ repo, reports, runs }) => {
    const stderr = sink();
    const code = await main([repo], {
      env: reviewEnv(reports, runs),
      stderr,
      stdout: sink(),
      runReview: async () => reviewed({ pass: true, text: '## Review\n\nREVIEW_RESULT=PASS' }),
    });
    assert.equal(code, 0);
    const named = /^review: report (.+)$/m.exec(stderr.text());
    assert.ok(named, 'the report path is named');
    const body = await readFile(named[1], 'utf8');
    assert.match(body, /^## Run$/m);
    assert.match(body, /^\| Stage \| Duration \| Tokens \| Requests \| Result \|$/m);
    assert.match(body, /^\| review-context-scout \|/m);
  });
});

test('Given the diff is over budget, When the host runs, Then it refuses in one line, records the refusal and exits 1', async () => {
  await withTempDirs(async ({ repo, reports, runs }) => {
    const stderr = sink();
    const code = await main([repo], {
      env: reviewEnv(reports, runs),
      stderr,
      stdout: sink(),
      runReview: async () => ({
        staged: true,
        refused: { refused: true, reason: 'too-many-paths', paths: 54, bytes: 1_800_000, maxPaths: 40, maxBytes: 1_500_000 },
      }),
    });
    assert.equal(code, 1);
    assert.match(stderr.text(), /^review: diff too large \(54 paths, 1\.8 MB; budget 40 paths, 1\.5 MB\)$/m);
    assert.doesNotMatch(stderr.text(), /^review: (PASS|BLOCK)/m);
    const records = await readRunRecords({ dir: runs });
    assert.equal(records[0].state, 'refused');
    assert.equal(records[0].verdict, 'REFUSED');
    assert.deepEqual(records[0].reasons, ['too-many-paths: 54 paths, 1.8 MB (max 40 paths, 1.5 MB)']);
  });
});

test('Given the diff is within budget, When the host runs, Then one line names the size and the budget before the review', async () => {
  await withTempDirs(async ({ repo, reports, runs }) => {
    const stderr = sink();
    const code = await main([repo], {
      env: reviewEnv(reports, runs),
      stderr,
      stdout: sink(),
      runReview: async () => ({
        ...reviewed({ pass: true, text: '## Review\n\nREVIEW_RESULT=PASS' }),
        budget: { refused: false, reason: null, paths: 23, bytes: 210_000, maxPaths: 40, maxBytes: 1_500_000 },
      }),
    });
    assert.equal(code, 0);
    assert.match(stderr.text(), /^review: diff 23 paths, 210\.0 KB \(budget 40 paths, 1\.5 MB\)$/m);
  });
});

test('Given a pass whose verdict carries a note, When the host runs, Then the verdict line stays exact and the note is its own line', async () => {
  await withTempDirs(async ({ repo, reports, runs }) => {
    const stderr = sink();
    const note = 're-verification rejected 1 finding(s) the report raised; the stages confirmed none';
    const code = await main([repo], {
      env: reviewEnv(reports, runs),
      stderr,
      stdout: sink(),
      runReview: async () => reviewed({ pass: true, notes: [note], text: '## Review\n\nREVIEW_RESULT=BLOCK' }),
    });
    assert.equal(code, 0);
    assert.match(stderr.text(), /^review: PASS$/m, 'a consumer of the exact line still sees it');
    assert.doesNotMatch(stderr.text(), /^review: PASS \(/m, 'no note is folded into the verdict line');
    assert.match(stderr.text(), /^review: note re-verification rejected 1 finding\(s\) the report raised; the stages confirmed none$/m);
  });
});

test('Given a block whose verdict carries a note, When the host runs, Then the note does not change the reason line', async () => {
  await withTempDirs(async ({ repo, reports, runs }) => {
    const stderr = sink();
    const code = await main([repo], {
      env: reviewEnv(reports, runs),
      stderr,
      stdout: sink(),
      runReview: async () => reviewed({
        pass: false,
        reasons: ['reviewer verdict BLOCK'],
        notes: ['re-verification confirmed 1 finding(s) the report raised'],
        text: '## Review\n\nREVIEW_RESULT=BLOCK',
      }),
    });
    assert.equal(code, 1);
    assert.match(stderr.text(), /^review: BLOCK \[FINDINGS\] \(reviewer verdict BLOCK\)$/m);
    assert.match(stderr.text(), /^review: note re-verification confirmed 1 finding\(s\) the report raised$/m);
  });
});

test('Given a running review, When a termination signal arrives, Then the record is interrupted and the process exits 1', async () => {
  const proc = new EventEmitter();
  const reasons = [];
  const exits = [];
  const release = interruptOnSignals(
    { interrupt: async reason => { reasons.push(reason); } },
    { proc, platform: 'linux', exit: code => exits.push(code) },
  );
  proc.emit('SIGTERM');
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(reasons, ['the review was interrupted by SIGTERM']);
  assert.deepEqual(exits, [1]);
  release();
  assert.equal(proc.listenerCount('SIGTERM'), 0, 'the handlers are removed on release');
});

test('Given interrupts enabled, When the host starts, Then termination handlers are installed for the run and released after it', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'host-signals-'));
  const signals = process.platform === 'win32' ? ['SIGINT', 'SIGTERM', 'SIGBREAK'] : ['SIGINT', 'SIGTERM', 'SIGHUP'];
  const before = new Map(signals.map(signal => [signal, new Set(process.listeners(signal))]));
  const during = new Map();
  let records = 0;
  try {
    const code = await main([dir], {
      env: { OMP_REVIEW_KIT_RUNS_DIR: dir },
      stderr: sink(),
      stdout: sink(),
      interrupts: true,
      runReview: async () => {
        for (const signal of signals) during.set(signal, process.listenerCount(signal));
        records = (await readdir(dir)).filter(name => name.endsWith('.json')).length;
        return { staged: false };
      },
    });
    assert.equal(code, 0);
    for (const signal of signals) {
      assert.equal(during.get(signal), before.get(signal).size + 1, `${signal} handler installed for the run`);
      assert.equal(process.listenerCount(signal), before.get(signal).size, `${signal} handler released after the run`);
    }
    assert.equal(records, 1, 'the run record exists before the review starts');
  } finally {
    for (const signal of signals) {
      for (const listener of process.listeners(signal)) {
        if (!before.get(signal).has(listener)) process.off(signal, listener);
      }
    }
    await rm(dir, { recursive: true, force: true });
  }
});
