import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test, { describe, it } from 'node:test';

function parseFrontmatter(content) {
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!match) return {};
  const lines = match[1].split('\n');
  const result = {};
  let currentKey = null;
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('- ') && currentKey) {
      if (!Array.isArray(result[currentKey])) result[currentKey] = [];
      result[currentKey].push(line.slice(2).trim());
      continue;
    }
    const colonIdx = line.indexOf(':');
    if (colonIdx !== -1) {
      const key = line.slice(0, colonIdx).trim();
      const val = line.slice(colonIdx + 1).trim();
      currentKey = key;
      if (val === '') {
        result[key] = [];
      } else {
        result[key] = val.replace(/^["']|["']$/g, '');
      }
    }
  }
  return result;
}

const reviewerKitAgent = await readFile('agents/reviewer-kit.md', 'utf8');
const scoutAgent = await readFile('agents/review-context-scout.md', 'utf8');
const hunterAgent = await readFile('agents/review-risk-hunter.md', 'utf8');
const verifierAgent = await readFile('agents/review-finding-verifier.md', 'utf8');
const realitySkill = await readFile('skills/reality-first-review/SKILL.md', 'utf8');
const multiStageSkill = await readFile('skills/multi-stage-review/SKILL.md', 'utf8');
const rangeAuditorAgent = await readFile('agents/review-range-auditor.md', 'utf8');
const rangeAuditSkill = await readFile('skills/range-audit/SKILL.md', 'utf8');
const slopSkill = await readFile('skills/slop/SKILL.md', 'utf8');
const slopAgent = await readFile('agents/slop.md', 'utf8');
const slopScoutAgent = await readFile('agents/slop-scout.md', 'utf8');
const slopVerifierAgent = await readFile('agents/slop-verifier.md', 'utf8');
const hookTemplate = await readFile('templates/githooks/pre-commit', 'utf8');
const manifest = JSON.parse(await readFile('package.json', 'utf8'));

describe('Feature: Multi-Stage Plugin Layout & Protocol Contracts', () => {
  it('manifest and skills declare fixed reviewer identities', () => {
    assert.equal(manifest.name, 'omp-reviewer-kit');
    assert.match(manifest.version, /^\d+\.\d+\.\d+$/);
    assert.equal(manifest.version, manifest.omp.version);
    assert.match(realitySkill, /name: reality-first-review/);
    assert.match(multiStageSkill, /name: multi-stage-review/);
    assert.match(rangeAuditSkill, /name: range-audit/);
    assert.match(slopSkill, /name: slop/);
    assert.match(realitySkill, /staged snapshot.*working tree/i);
    assert.match(realitySkill, /Verified-OK/);
    assert.match(realitySkill, /Anti-neuroslop contract/);
    assert.match(realitySkill, /six neuroslop forms/i);
    assert.match(realitySkill, /red question/i);
    assert.match(realitySkill, /Self-tool rule/);
    assert.match(realitySkill, /Vacuum checklist/);
    assert.match(realitySkill, /Triage/);
    // Coverage-blocking rule must be bound to harness-exercisable code, same as the agent contracts.
    assert.match(realitySkill, /can exercise for its file class\/runtime/i);
    assert.match(realitySkill, /suppressed_coverage_items/);
    assert.match(realitySkill, /rejected_coverage_gaps/);
    assert.match(realitySkill, /Blocking and non-blocking/);
  });

  it('pre-commit hook derives the repository from its own trusted path without invoking Git', () => {
    assert.match(hookTemplate, /hook_dir=\$\(CDPATH= cd/);
    assert.match(hookTemplate, /root=\$\(CDPATH= cd/);
    assert.doesNotMatch(hookTemplate, /(^|\s)git(?:\s|$)/m);
  });

  it('reviewer-kit is a blocking synthesizer: no spawns, no task tool, read-only tools only', () => {
    const fm = parseFrontmatter(reviewerKitAgent);
    assert.equal(fm.name, 'reviewer-kit');
    assert.equal(fm.model, '@task', 'review agents use the OMP task model role');
    assert.equal(fm.blocking, 'true');

    // The host runs the stages; the agent writes the report and must not spawn or mutate anything.
    assert.equal(fm.spawns, undefined, 'the synthesizer spawns no specialist');
    const tools = fm.tools.split(',').map(t => t.trim());
    assert.ok(!tools.includes('task'));
    assert.ok(!tools.includes('edit'));
    assert.ok(!tools.includes('write'));

    // Autoloads both review methodology and protocol skills
    assert.ok(Array.isArray(fm.autoloadSkills));
    assert.ok(fm.autoloadSkills.includes('reality-first-review'));
    assert.ok(fm.autoloadSkills.includes('multi-stage-review'));
  });

  it('reviewer-kit body pins the report sections and the solitary marker; the stage order lives in the host pipeline', async () => {
    // The order is code, not prose: the host runs scout, hunters, maintainability, verifier.
    const { planStages } = await import('../src/domain/review-journal.mjs');
    assert.deepEqual(planStages({ lanes: ['correctness'], maintainabilityPlanned: true }), [
      'review-context-scout',
      'review-risk-hunter:correctness',
      'review-maintainability',
    ]);
    const nativeReview = await readFile('src/native/native-review.mjs', 'utf8');
    assert.match(nativeReview, /planSteps\(/);
    assert.match(nativeReview, /VERIFIER_STAGE/);
    assert.doesNotMatch(reviewerKitAgent, /Stage 1: Context Scout/);

    assert.match(reviewerKitAgent, /### Review coverage/);
    assert.match(reviewerKitAgent, /### Confirmed findings/);
    assert.match(reviewerKitAgent, /### Unproven\/rejected summary/);
    assert.match(reviewerKitAgent, /### Verified-OK/);
    assert.match(reviewerKitAgent, /### Required test coverage/);
    // The native host reads the verdict marker and the report only: no rejection envelope exists any more.
    assert.doesNotMatch(reviewerKitAgent, /\bcoverage_required\b|\bcoverage_items\b|REVIEW_REJECTION_ENVELOPE|review-rejection-envelope@1/);
    assert.match(reviewerKitAgent, /### Notes/);
    // Suppressed coverage items must leave a durable record in ### Notes —
    // sourced from the three producer records on every surface.
    assert.match(reviewerKitAgent, /MUST be mirrored/i);
    assert.match(multiStageSkill, /MUST be mirrored/i);
    // The same commit's three other suppression surfaces must be pinned too,
    // or deleting the clause regresses the coverage-gate fix with no test signal.
    assert.match(scoutAgent, /no runnable harness in this repository can exercise for its file class/i);
    assert.match(hunterAgent, /no runnable harness in this repository can execute for that file's runtime/i);
    assert.match(hunterAgent, /byte-identical copies of untested code already committed elsewhere/i);
    assert.match(verifierAgent, /byte-identical copy of untested code already committed elsewhere/i);
    assert.match(multiStageSkill, /that a runnable test harness in this repository can exercise for its file class\/runtime/i);
    assert.match(verifierAgent, /no runnable harness in this repository can exercise the code for its file class\/runtime/i);
    assert.match(multiStageSkill, /no runnable harness in this repository can execute for that file's runtime/i);
    assert.match(multiStageSkill, /no runnable harness in this repository covers the file's class\/runtime/i);
    // Producer records making suppressed items mirroring structurally possible.
    assert.match(scoutAgent, /non_coverable_items/);
    assert.match(hunterAgent, /suppressed_coverage_items/);
    assert.match(verifierAgent, /rejected_coverage_gaps/);
    assert.match(reviewerKitAgent, /non_coverable_items/);
    assert.match(reviewerKitAgent, /suppressed_coverage_items/);
    assert.match(reviewerKitAgent, /rejected_coverage_gaps/);
    assert.match(multiStageSkill, /non_coverable_items/);
    assert.match(multiStageSkill, /suppressed_coverage_items/);
    assert.match(multiStageSkill, /rejected_coverage_gaps/);
    // Byte-identical exemption bounded to equally non-coverable destinations.
    assert.match(hunterAgent, /equally non-coverable/i);
    assert.match(verifierAgent, /equally non-coverable/i);
    assert.match(multiStageSkill, /equally non-coverable/i);
    // The prompt-side inputs of the removed pipeline are gone from the orchestrator.
    assert.doesNotMatch(reviewerKitAgent, /suspicion map|execution evidence|PREVIOUS ROUND|HUNTER SHARDS|NATIVE REVIEW BATCH PLAN/);

    assert.match(reviewerKitAgent, /REVIEW_RESULT=PASS/);
    assert.match(reviewerKitAgent, /REVIEW_RESULT=BLOCK/);
    assert.doesNotMatch(reviewerKitAgent, /Stage [1-4]:/);
    assert.match(reviewerKitAgent, /staged snapshot/i);
    assert.match(reviewerKitAgent, /stage results/i);
    assert.doesNotMatch(reviewerKitAgent, /Pass that exact `model` selector/);
  });

  it('review-profile contract: spec-docs reduced path is pinned across skill, host plan, and specialists', async () => {
    // SKILL is the single source of truth for the profile.
    assert.match(multiStageSkill, /Review profiles/);
    assert.match(multiStageSkill, /spec-docs/);
    assert.match(multiStageSkill, /content-risk/);
    assert.match(multiStageSkill, /file-classes\.json/);
    assert.match(multiStageSkill, /file-classes@1/);
    assert.match(multiStageSkill, /MUST NOT run the correctness lane/);
    // The host branches: the verifier is planned for `full` always, and for `spec-docs` only when a
    // hunter emitted a candidate. The synthesizer only reports what the stages produced.
    const nativeReview = await readFile('src/native/native-review.mjs', 'utf8');
    // One predicate decides the verifier in both places, so the branch lives in
    // its own module and the pipeline only feeds it the facts.
    assert.match(nativeReview, /verifierPlanned\(\{/);
    assert.match(nativeReview, /laneResults\(lanes, evidence\)/);
    const stageTasks = await readFile('src/native/stage-tasks.mjs', 'utf8');
    assert.match(stageTasks, /export function verifierPlanned/);
    assert.match(stageTasks, /profile === 'full'/);
    assert.match(reviewerKitAgent, /stage results/i);
    // Hunter accepts the third lane; schema enum must cover all three.
    assert.match(hunterAgent, /lane: "content-risk"/);
    assert.match(hunterAgent, /"correctness \| security \| content-risk"/);
    // Verifier skips coverage work under spec-docs.
    assert.match(verifierAgent, /Profile-aware coverage/);
    assert.match(verifierAgent, /spec-docs/);
    // Scout scopes scouting under spec-docs.
    assert.match(scoutAgent, /spec-docs/);
    assert.match(scoutAgent, /file-classes\.json/);
  });

  it('review-profile contract: the native assignment names the profile and the staged snapshot manifest', async () => {
    const { buildAssignment } = await import('../src/native/assignment.mjs');
    const assignment = buildAssignment({
      context: {
        snapshot: { dir: '/tmp/snap', diffHash: 'a'.repeat(64), changedPaths: ['docs/SPEC.md'] },
        repo: '/repo',
        profile: 'spec-docs',
        lanes: ['content-risk'],
      },
    });
    assert.match(assignment, /^Review profile for this diff: spec-docs$/m);
    assert.match(assignment, /^Risk lanes for this diff: \["content-risk"\]$/m);
    assert.match(assignment, /^File-class manifest .*: \/tmp\/snap\/\.review\/file-classes\.json$/m);
    const snapshotSrc = await readFile('src/native/snapshot.mjs', 'utf8');
    assert.match(snapshotSrc, /file-classes\.json/);
  });
  it('coverage gate pins the impact floor, the test-class exemption, and per-item harness scoping', () => {
    const scout = JSON.parse(parseFrontmatter(scoutAgent).output);
    const scoutItem = scout.properties.coverage_map.items;
    assert.ok(scoutItem.required.includes('file_class'));
    assert.ok(scoutItem.required.includes('test_harness'));
    assert.deepEqual(scoutItem.properties.file_class.enum, ['executable', 'test', 'prompt', 'spec', 'docs', 'config', 'data']);
    assert.deepEqual(scoutItem.properties.test_harness.enum, ['present', 'absent']);

    const hunter = JSON.parse(parseFrontmatter(hunterAgent).output);
    const hunterGap = hunter.properties.coverage_gaps.items;
    assert.ok(hunterGap.required.includes('severity'));
    assert.ok(hunterGap.required.includes('impact'));
    assert.deepEqual(hunterGap.properties.severity.enum, ['blocking', 'advisory']);
    assert.equal(hunterGap.properties.impact.type, 'string');
    assert.equal(hunterGap.properties.test_harness.type, 'string');

    const verifier = JSON.parse(parseFrontmatter(verifierAgent).output);
    const verifiedGap = verifier.properties.confirmed_coverage_gaps.items;
    assert.ok(verifiedGap.required.includes('severity'));
    assert.ok(verifiedGap.required.includes('impact'));
    assert.deepEqual(verifiedGap.properties.severity.enum, ['blocking', 'advisory']);

    assert.match(hunterAgent, /say which impact you could not prove/);
    assert.match(hunterAgent, /Skip every `test`-class entry on ground `test-class`/);
    assert.match(verifierAgent, /Reject a gap in a `test`-class file/);
    assert.match(verifierAgent, /advisory-impact/);
    assert.match(reviewerKitAgent, /Never list an advisory gap, a `test`-class gap, or a gap whose per-entry `test_harness` is `absent`/);
    assert.match(reviewerKitAgent, /A coverage gap never blocks on its own/);
    assert.match(multiStageSkill, /Impact floor: a gap is `severity: "blocking"` only/);
    assert.match(realitySkill, /A gap blocks only when it states a concrete, reachable failure or cost/);
  });

  it('the host dispatches and the synthesizer never spawns; specialists read the skills named to them', async () => {
    assert.match(reviewerKitAgent, /You do not spawn subagents and you do not re-run a stage/);
    const pipeline = await readFile('src/native/stage-pipeline.mjs', 'utf8');
    assert.match(pipeline, /worker\.run\(step\.agent, step\.name, task, signal\)/);
    assert.match(scoutAgent, /read those skill files first/);
    assert.match(hunterAgent, /read those skill files before hunting/);
  });

  it('all review subagents strictly exclude mutation tools and task spawning', () => {
    const subagents = [
      { name: 'review-context-scout', content: scoutAgent },
      { name: 'review-risk-hunter', content: hunterAgent },
      { name: 'review-finding-verifier', content: verifierAgent },
    ];

    for (const { name, content } of subagents) {
      const fm = parseFrontmatter(content);
      assert.equal(fm.blocking, 'true', `${name} must declare blocking: true`);
      const tools = fm.tools.split(',').map(t => t.trim());
      assert.ok(!tools.includes('edit'), `${name} must not contain edit tool`);
      assert.ok(!tools.includes('write'), `${name} must not contain write tool`);
      assert.ok(!tools.includes('task'), `${name} must not contain task spawning tool`);
      assert.ok(!fm.spawns, `${name} must not declare spawns`);
    }
  });

  it('review-context-scout specifies read-only context output schema and forbids verdict markers', () => {
    const fm = parseFrontmatter(scoutAgent);
    assert.equal(fm.model, '@task', 'review agents use the OMP task model role');
    assert.match(scoutAgent, /"change_goal"/);
    assert.match(scoutAgent, /"changed_paths"/);
    assert.match(scoutAgent, /"relevant_consumers"/);
    assert.match(scoutAgent, /"invariants"/);
    assert.match(scoutAgent, /"test_evidence"/);
    assert.match(scoutAgent, /"unknowns"/);
    assert.match(scoutAgent, /"reviewed_paths"/);
    assert.match(scoutAgent, /"claims"/);
    assert.match(scoutAgent, /"declared_checks"/);
    assert.match(scoutAgent, /do not emit verdict markers/i);
    assert.match(scoutAgent, /existing `invariants` and `relevant_consumers`/);
    assert.match(scoutAgent, /`unknowns`/);
    assert.match(scoutAgent, /staged snapshot/i);
    assert.match(scoutAgent, /test evidence/i);
    assert.match(scoutAgent, /"coverage_map"/);
    assert.match(scoutAgent, /"test_harness"/);
    assert.match(scoutAgent, /"covering_test"/);
    assert.doesNotMatch(scoutAgent, /platform_primitives/);
  });

  it('review-risk-hunter uses one shared candidate schema for both correctness and security lanes', () => {
    const fm = parseFrontmatter(hunterAgent);
    assert.equal(fm.model, '@task', 'review agents use the OMP task model role');
    assert.match(hunterAgent, /lane: "correctness"/);
    assert.match(hunterAgent, /lane: "security"/);
    assert.match(hunterAgent, /"candidate_id"/);
    assert.match(hunterAgent, /"priority": "P1 \| P2"/);
    assert.match(hunterAgent, /"line_start"/);
    assert.match(hunterAgent, /"line_end"/);
    assert.match(hunterAgent, /"observed_behavior"/);
    assert.match(hunterAgent, /"expected_behavior"/);
    assert.match(hunterAgent, /"trigger_scenario"/);
    assert.match(hunterAgent, /"impact"/);
    assert.match(hunterAgent, /"evidence"/);
    const example = JSON.parse(hunterAgent.match(/```json\r?\n([\s\S]*?)\r?\n```/)[1]);
    assert.equal(typeof example.candidates[0].red_proof, 'string');
    const output = JSON.parse(fm.output);
    assert.ok(output.properties.candidates.items.required.includes('red_proof'));
    assert.equal(output.properties.candidates.items.properties.red_proof.type, 'string');
    assert.match(hunterAgent, /Neuroslop Pass/);
    assert.match(hunterAgent, /Anti-Noise Prohibitions/);
    assert.match(hunterAgent, /Do not emit verdict markers/i);
    assert.match(hunterAgent, /Anti-Parasitic Correctness Gate/);
    assert.match(hunterAgent, /compatibility surface with no live consumer/);
    assert.match(hunterAgent, /Compatibility Surface: the sixth form/);
    assert.match(hunterAgent, /labels the new shape with an old version/);
    assert.match(hunterAgent, /evidence proves both conditions/);
    assert.match(hunterAgent, /adds no product capability/);
    assert.match(hunterAgent, /correctness lane.*test|test.*correctness lane/i);
    assert.match(hunterAgent, /YAGNI|unnecessary/i);
    assert.match(hunterAgent, /"coverage_gaps"/);
    assert.match(hunterAgent, /"required_tests"/);
    assert.match(hunterAgent, /"mutant"/);
    assert.match(hunterAgent, /staged snapshot/i);
    assert.match(hunterAgent, /Do not flag a Port\/Adapter or Template Method that adds a real capability/);
    assert.doesNotMatch(hunterAgent, /lane: \"architecture\"/);
    assert.doesNotMatch(hunterAgent, /defect_class: \"parasitic_architecture\"/);
  });

  it('review-finding-verifier enforces mandatory disposition values and forbids verdict markers', () => {
    const fm = parseFrontmatter(verifierAgent);
    assert.equal(fm.model, '@task', 'review agents use the OMP task model role');
    assert.match(verifierAgent, /"disposition": "confirmed \| rejected \| not_proven"/);
    assert.match(verifierAgent, /"confirmed_findings"/);
    const example = JSON.parse(verifierAgent.match(/```json\r?\n([\s\S]*?)\r?\n```/)[1]);
    assert.equal(example.decisions[0].triage, 'lie | stale_record | disclosed_gap | not_applicable');
    const output = JSON.parse(fm.output);
    assert.ok(output.properties.decisions.items.required.includes('triage'));
    assert.deepEqual(output.properties.decisions.items.properties.triage.enum, ['lie', 'stale_record', 'disclosed_gap', 'not_applicable']);
    assert.match(verifierAgent, /Neuroslop confirmation/);
    assert.match(verifierAgent, /Self-tool audit/);
    assert.match(verifierAgent, /Adversarial Verification Checks/);
    assert.match(verifierAgent, /Upstream Defenses/);
    assert.match(verifierAgent, /must NOT suggest replacement patches or emit verdict markers/i);
    assert.match(verifierAgent, /staged snapshot/i);
    assert.match(verifierAgent, /"confirmed_coverage_gaps"/);
    assert.match(verifierAgent, /Coverage gaps/);
    assert.match(verifierAgent, /proves both an existing mechanism/);
    assert.match(verifierAgent, /dead-compatibility candidate/);
    assert.match(verifierAgent, /zero new product capability/);
    assert.match(verifierAgent, /public user-facing CLIs/);
    assert.match(verifierAgent, /remote untrusted payloads/);
    assert.match(verifierAgent, /staged snapshot/i);
  });

  it('multi-stage-review skill codifies the ordered protocol and schemas', () => {
    assert.match(multiStageSkill, /Stage 1: Context Scout/);
    assert.match(multiStageSkill, /Stage 2: Parallel Risk Hunting/);
    assert.match(multiStageSkill, /Stage 3: Adversarial Verification/);
    assert.match(multiStageSkill, /Stage 4: Orchestrator Synthesis/);
    assert.match(multiStageSkill, /Anti-Noise Prohibitions/);
    assert.match(multiStageSkill, /REVIEW_RESULT=PASS/);
    assert.match(multiStageSkill, /REVIEW_RESULT=BLOCK/);
    assert.match(multiStageSkill, /Anti-Parasitic Correctness Gate/);
    assert.match(multiStageSkill, /compatibility surface with no live consumer/);
    assert.match(multiStageSkill, /both repository or declared-framework evidence/);
    assert.doesNotMatch(multiStageSkill, /review-rejection-envelope@1|coverage_required/);
    assert.match(multiStageSkill, /staged snapshot.*working tree/i);
    assert.match(multiStageSkill, /test evidence.*YAGNI|YAGNI.*test evidence/i);
    assert.match(multiStageSkill, /Verified-OK/);
    assert.match(multiStageSkill, /red_proof/);
    assert.match(multiStageSkill, /declared_checks/);
    assert.match(multiStageSkill, /### Notes/);
    assert.match(multiStageSkill, /### Required test coverage/);
    assert.match(multiStageSkill, /coverage_map/);
    assert.match(multiStageSkill, /confirmed_coverage_gaps/);
    assert.match(multiStageSkill, /triage/);
    assert.match(multiStageSkill, /coverage_gaps/);
    assert.doesNotMatch(multiStageSkill, /lane: \"architecture\"/);
    assert.doesNotMatch(multiStageSkill, /platform_primitives/);
  });

  it('slop skill codifies the 2-in-1 adversarial audit doctrine with hook scoping guard', () => {
    assert.match(slopSkill, /^name:\s*slop$/m);
    assert.match(slopSkill, /Parasitic Architecture Audit/);
    assert.match(slopSkill, /Spec Slop & Integrity Audit/);
    assert.match(slopSkill, /Anti-Noise Gate/);
    assert.match(slopSkill, /Reviewer Kit Hook Scoping Guard/);
    assert.match(slopSkill, /REVIEW_RESULT=PASS/);
    assert.match(slopSkill, /REVIEW_RESULT=BLOCK/);
    assert.match(slopSkill, /VERDICT:\s*\[BLOCKED\s*\|\s*CLEAN\s*\|\s*ACCEPTABLE_WITH_NOTES\]/);
  });

  it('slop orchestrator is a blocking agent spawning exactly slop-scout and slop-verifier with the VERDICT contract', () => {
    const fm = parseFrontmatter(slopAgent);
    assert.equal(fm.name, 'slop');
    assert.equal(fm.model, undefined, 'agents inherit the OMP default model role');
    assert.equal(fm.blocking, 'true');

    const tools = fm.tools.split(',').map(t => t.trim());
    assert.ok(tools.includes('task'));
    assert.ok(!tools.includes('edit'));
    assert.ok(!tools.includes('write'));

    const spawns = fm.spawns.split(',').map(s => s.trim());
    assert.deepEqual(spawns.sort(), ['slop-scout', 'slop-verifier'].sort());

    assert.ok(Array.isArray(fm.autoloadSkills));
    assert.ok(fm.autoloadSkills.includes('slop'));
    assert.ok(fm.autoloadSkills.includes('reality-first-review'));

    assert.match(slopAgent, /Stage 1: Candidate Scout/);
    assert.match(slopAgent, /Stage 2: Adversarial Verification/);
    assert.match(slopAgent, /Stage 3: Orchestrator Synthesis/);
    assert.match(slopAgent, /agent `slop-scout`/);
    assert.match(slopAgent, /agent `slop-verifier`/);
    assert.match(slopAgent, /VERDICT: \[BLOCKED \| CLEAN \| ACCEPTABLE_WITH_NOTES\]/);
    assert.match(slopAgent, /VERDICT: ERROR/);
    assert.match(slopAgent, /NOT a clean result/);
    assert.match(slopAgent, /omit `model`, `outputSchema`, `schemaMode`, and `isolated`/);
    assert.match(slopAgent, /yield/);
    assert.doesNotMatch(slopAgent, /REVIEW_RESULT=/);
  });

  it('slop-scout and slop-verifier are read-only specialists without task spawning', () => {
    const subagents = [
      { name: 'slop-scout', content: slopScoutAgent },
      { name: 'slop-verifier', content: slopVerifierAgent },
    ];

    for (const { name, content } of subagents) {
      const fm = parseFrontmatter(content);
      assert.equal(fm.name, name);
      assert.equal(fm.model, undefined, `${name} inherits the OMP default model role`);
      assert.equal(fm.blocking, 'true', `${name} must declare blocking: true`);
      const tools = fm.tools.split(',').map(t => t.trim());
      assert.ok(!tools.includes('edit'), `${name} must not contain edit tool`);
      assert.ok(!tools.includes('write'), `${name} must not contain write tool`);
      assert.ok(!tools.includes('task'), `${name} must not contain task spawning tool`);
      assert.ok(!fm.spawns, `${name} must not declare spawns`);
      assert.ok(fm.autoloadSkills.includes('slop'), `${name} must autoload the slop skill`);
      assert.match(content, /yield/);
    }

    assert.match(slopScoutAgent, /"candidates"/);
    assert.match(slopScoutAgent, /"suspectedCategory": "P1_BLOCKER \| P2_PARASITIC_OR_SLOP \| P3_DRIFT"/);
    assert.match(slopScoutAgent, /"summary"/);
    assert.match(slopScoutAgent, /do not emit verdict markers/i);

    assert.match(slopVerifierAgent, /"verified"/);
    assert.match(slopVerifierAgent, /"rejectedCount"/);
    assert.match(slopVerifierAgent, /"verdict": "BLOCKED \| CLEAN \| ACCEPTABLE_WITH_NOTES"/);
    assert.match(slopVerifierAgent, /"verdictReason"/);
    assert.match(slopVerifierAgent, /Anti-Noise Gate/);
    assert.match(slopVerifierAgent, /Can it turn red/);
    assert.match(slopVerifierAgent, /Grounding/);
    assert.match(slopVerifierAgent, /must NOT suggest replacement patches or emit verdict markers/i);
  });
});

describe('Agent model inheritance', () => {
  it('review-range-auditor inherits the OMP default model role', () => {
    const fm = parseFrontmatter(rangeAuditorAgent);
    assert.equal(fm.name, 'review-range-auditor');
    assert.equal(fm.model, undefined, 'agents inherit the OMP default model role');
  });
});
