// Given/When/Then over the caller-facing contract: the injected instructions and the skill are
// the only procedure an agent that runs `git commit` is told to load, so the evidence-first
// sequence has to be present there, not only in the reviewer's own contract.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import { reviewInstructions } from '../src/domain/review-instructions.mjs';

const kitRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('Given the injected contract, When an agent reads it before committing, Then the evidence-first sequence is named', () => {
  const text = reviewInstructions();
  assert.match(text, /EVIDENCE_STAGED/);
  assert.match(text, /only `evidence\/\*` first \(before a merge commit\)/);
  assert.match(text, /staging records with the change certifies nothing/);
  assert.match(text, /journal replay/);
  assert.match(text, /never kill the host process/);
});

test('Given the skill procedure, When it explains a BLOCK, Then every evidence block shape has its fix', async () => {
  const skill = await readFile(path.join(kitRoot, 'skills', 'using-reviewer-kit', 'SKILL.md'), 'utf8');
  assert.match(skill, /EVIDENCE_REQUIRED/);
  assert.match(skill, /evidence not proven/);
  assert.match(skill, /### Evidence/);
  assert.match(skill, /BEFORE the merge commit/);
  assert.match(skill, /infrastructure BLOCK/);
  assert.match(skill, /attempted 1 model\(s\)/);
  assert.match(skill, /OMP_REVIEW_KIT_JOURNAL=off/);
});
