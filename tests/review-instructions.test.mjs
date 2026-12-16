// Given/When/Then over the caller-facing contract: the injected instructions and the skill are
// the only procedure an agent that runs `git commit` is told to load, so the evidence-first
// sequence has to be present there, not only in the reviewer's own contract.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import { createHash } from 'node:crypto';
import { buildAssignment } from '../src/native/assignment.mjs';
import { POLICY_VERSION, RULES, POLICY_DIGEST, requirements } from '../src/domain/review-policy.mjs';
import { reviewInstructions } from '../src/domain/review-instructions.mjs';

const kitRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('Given a versioned rule catalog, When the launcher and assignments select obligations, Then the digest covers all rules, including exemptions', () => {
  const digest = createHash('sha256').update(JSON.stringify([POLICY_VERSION, RULES])).digest('hex');
  assert.equal(POLICY_DIGEST, digest);
  const changed = structuredClone(RULES);
  changed.evidence.requires += ' plus one more requirement';
  for (const inputs of [[POLICY_VERSION, changed], [POLICY_VERSION]]) {
    assert.notEqual(POLICY_DIGEST, createHash('sha256').update(JSON.stringify(inputs)).digest('hex'));
  }
  for (const [profile, file, excluded] of [['full', 'server.go', []], ['full', 'evidence/run.json', ['evidence']], ['spec-docs', 'README.md', ['coverage', 'maintainability']]]) {
    const context = { profile, lanes: [], snapshot: { dir: 'snapshot', changedPaths: [file] } };
    const mirrors = Array.from({ length: 13 }, (_, i) => ({ canonical: 'source' + i, copies: ['mirror' + i] }));
    const text = buildAssignment({ context, mirrors, evidence: { checks: [{ id: 'E1', missing_fields: ['cache.hit'] }] } });
    assert.ok(text.includes('Review policy: ' + digest));
    const expected = Object.keys(RULES).filter(id => !excluded.includes(id));
    assert.deepEqual(requirements({ profile, evidenceOnly: file.startsWith('evidence/') }).map(rule => rule.id), expected);
    for (const [id, rule] of Object.entries(RULES)) assert.equal(text.includes('- ' + id + ' (' + rule.stage + '): ' + rule.requires), expected.includes(id));
    assert.match(text, /source11 = mirror11/);
    assert.doesNotMatch(text, /source12 = mirror12/);
    assert.match(text, /and 1 more mirror group/);
    assert.match(text, /missing cache.hit/);
  }
});

test('Given the author instructions, When recovering after a hook refusal, Then each host offers one current command grammar', async () => {
  const docs = [reviewInstructions(), reviewInstructions({ skill: false }),
    await readFile(path.join(kitRoot, 'skills/using-reviewer-kit/SKILL.md'), 'utf8'),
    (await readFile(path.join(kitRoot, 'README.md'), 'utf8')).split('### Commit a staged change')[1].split('Every review is journaled')[0]];
  for (const text of docs) {
    for (const command of ['commit --context <file|-> -m <message>', 'continue [deliveryId] [--context <file|->] [-m <message>]',
      '--repo <root>', 'CONTEXT_REQUIRED', 'JSON by default', 'status [deliveryId]', 'resume [deliveryId]',
      'follow <runId> [--timeout <seconds>]', 'result <runId>', 'dispute <deliveryId> <findingId> --evidence <file|->']) assert.ok(text.includes(command), command);
    assert.doesNotMatch(text, /--(?:commit|continue|prepare|result|dispute|resume|status|requirements|json)\b|--context (?:show|request|submit)/);
  }
});

test('Given the injected contract, When an agent reads it before committing, Then the evidence-first sequence is named', () => {
  const text = reviewInstructions();
  assert.match(text, /`prepare`/);
  assert.match(text, /`requirements`/);
  assert.doesNotMatch(text, /one exception|tier validates/);
  assert.match(text, /EVIDENCE_STAGED/);
  assert.match(text, /commit evidence to base for external-provider/);
  assert.match(text, /internal-test.*deployment-execution/);
  assert.match(text, /staged owner waiver is never accepted/);
  assert.match(text, /journal replay/);
  assert.match(text, /never kill the host process/);
  assert.match(text, /Test coverage blocks per changed behavior/);
  assert.match(text, /fails if the behavior is reverted/);
});

test('Given the skill procedure, When it explains a BLOCK, Then every evidence block shape has its fix', async () => {
  const skill = await readFile(path.join(kitRoot, 'skills', 'using-reviewer-kit', 'SKILL.md'), 'utf8');
  assert.match(skill, /`prepare`/);
  assert.doesNotMatch(skill, /single exception|staged evidence certifies its own/);
  assert.match(skill, /EVIDENCE_REQUIRED/);
  assert.match(skill, /evidence not proven/);
  assert.match(skill, /### Evidence/);
  assert.match(skill, /BEFORE the merge commit/);
  assert.match(skill, /infrastructure BLOCK/);
  assert.match(skill, /attempted 1 model\(s\)/);
  assert.match(skill, /OMP_REVIEW_KIT_JOURNAL=off/);
  assert.match(skill, /## What blocks a commit: defects and test coverage/);
  assert.match(skill, /covering_test|would fail if that behavior were reverted/);
  assert.match(skill, /mutation\*\* test naming/);
  assert.match(skill, /Enumerate the branches of your changed behavior/);
});
