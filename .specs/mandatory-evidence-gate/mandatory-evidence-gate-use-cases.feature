@feature1
Feature: Mandatory evidence gate — use cases

  @case:UC-1 @story:US-1
  Rule: A missing manifest and waiver refuses before the model
    Actor: the calling agent
    Boundary: the pre-commit review hook
    Trigger: a commit without a base evidence manifest or waiver
    Precondition: the repository's base revision has no evidence/manifest.json
    Success: review: EVIDENCE_REQUIRED is printed before any model and the commit is refused
    Step: request | the agent runs git commit
    Step: refuse | the hook prints EVIDENCE_REQUIRED and exits non-zero
    Branch: no-manifest-blocks | refuse | the base revision has no manifest or waiver | review: EVIDENCE_REQUIRED is printed and no model starts | end
    Branch: docs-only-blocks | refuse | only a documentation file is staged | review: EVIDENCE_REQUIRED is printed | end
    Branch: pre-model-ux | refuse | the base revision has no manifest or waiver | review: EVIDENCE_REQUIRED is printed with the exact recovery steps and no model starts | end
    ScenarioRef: no-manifest-blocks | SCEN-uc-1
    ScenarioRef: docs-only-blocks | SCEN-uc-2
    ScenarioRef: pre-model-ux | SCEN-uc-11
    @id:SCEN-uc-1 @AC-1.1
    Scenario: No manifest blocks the commit
      Given a repository whose base revision has no evidence/manifest.json
      When a code or documentation change is committed
      Then review: EVIDENCE_REQUIRED is printed
      And no model starts
      And the exit code is non-zero

    @id:SCEN-uc-2 @AC-2.1
    Scenario: Documentation-only changes also block
      Given the same repository
      When only a documentation file is committed
      Then review: EVIDENCE_REQUIRED is printed

    @id:SCEN-uc-11 @AC-3.1
    Scenario: The refusal happens before any model
      Given a repository whose base revision has no evidence/manifest.json and no waiver
      When a code or documentation change is attempted
      Then review: EVIDENCE_REQUIRED is printed with the changed paths, required files, schema, sha256 rule and bootstrap commands
      And no model or provider request is started

  @case:UC-2 @story:US-1
  Rule: A valid manifest runs the evidence stage
    Actor: the calling agent
    Boundary: the staged review and the base evidence records
    Trigger: a commit with a valid base evidence manifest
    Precondition: evidence/manifest.json and its records are committed in the base revision
    Success: the evidence stage reports conflict and the review blocks with evidence contradicted: E1
    Step: request | the agent runs git commit
    Step: reconcile | the evidence stage compares the staged test with the records
    Branch: valid-manifest-conflict | reconcile | the staged test contradicts the measured records | the review blocks with evidence contradicted: E1 | end
    ScenarioRef: valid-manifest-conflict | SCEN-uc-3
    @id:SCEN-uc-3 @AC-5.1
    Scenario: A conflicting test blocks with its evidence id
      Given a base revision with a valid evidence manifest
      When a conflicting test is committed
      Then the evidence stage reports conflict
      And the review blocks with evidence contradicted: E1

  @case:UC-3 @story:US-2
  Rule: A base-committed owner waiver allows the review
    Actor: the owner
    Boundary: evidence/manifest.json in the base revision
    Trigger: a commit with an owner-approved waiver
    Precondition: the waiver is committed in the base revision and names owner, reason, scope and expiry
    Success: the review proceeds without the evidence stage and records the waiver
    Step: request | the caller runs git commit
    Step: accept | the review records the waiver and continues
    Branch: owner-waiver | accept | the base revision has an owner-approved waiver | the review proceeds and records the waiver | end
    ScenarioRef: owner-waiver | SCEN-uc-4
    @id:SCEN-uc-4 @AC-6.1
    Scenario: The waiver is recorded
      Given a base revision with an owner-approved waiver
      When a change is committed
      Then the review proceeds without the evidence stage
      And the report records the waiver

  @case:UC-4 @story:US-1
  Rule: Staged evidence and staged waivers are rejected
    Actor: the calling agent
    Boundary: the staged index versus the base revision
    Trigger: a commit that stages evidence/manifest.json or evidence/records.md
    Precondition: the base revision is the only evidence trust anchor
    Success: the review blocks with the staged-evidence reason
    Step: request | the agent runs git commit
    Step: reject | the host adds the staged-evidence block
    Branch: staged-evidence-rejected | reject | evidence is staged with the change | the review blocks with the staged-evidence reason | end
    ScenarioRef: staged-evidence-rejected | SCEN-uc-5
    @id:SCEN-uc-5 @AC-4.1
    Scenario: A staged manifest cannot enable the review
      Given a staged evidence/manifest.json
      When the commit is attempted
      Then the staged-evidence block is added

  @case:UC-5 @story:US-1
  Rule: The manifest scope covers every changed path
    Actor: the calling agent
    Boundary: the manifest scope and the changed paths
    Trigger: a commit with a path outside the manifest scope
    Precondition: the base manifest declares a scope
    Success: review: EVIDENCE_REQUIRED names the uncovered path
    Step: request | the agent runs git commit
    Step: check | the gate compares the changed paths with the scope
    Branch: scope-miss | check | a changed path is outside the manifest scope | review: EVIDENCE_REQUIRED names the uncovered path | end
    ScenarioRef: scope-miss | SCEN-uc-6
    @id:SCEN-uc-6 @AC-7.1
    Scenario: An uncovered path is refused
      Given a valid manifest whose scope does not cover the changed path
      When the commit is attempted
      Then review: EVIDENCE_REQUIRED names the uncovered path

  @case:UC-6 @story:US-1
  Rule: The calling agent can bootstrap evidence
    Actor: the calling agent
    Boundary: the repository evidence directory
    Trigger: the EVIDENCE_REQUIRED refusal
    Precondition: the agent has measured records or a probe to run
    Success: the review proceeds with the valid evidence and a changed journal key
    Step: init | the agent runs --evidence init
    Step: measure | the agent fills measured records
    Step: commit | the agent commits only the evidence into a base commit
    Step: retry | the agent repeats the original commit
    Branch: bootstrap | retry | the agent committed measured evidence into the base revision | the review proceeds and the journal key includes the evidence identity | end
    ScenarioRef: bootstrap | SCEN-uc-7
    @id:SCEN-uc-7 @AC-8.1
    Scenario: Bootstrap and retry
      Given a repository without evidence
      When the agent runs --evidence init, fills measured records, commits only the evidence into a base commit and repeats the original commit
      Then the review proceeds with the valid evidence
      And the journal key includes the evidence identity

  @case:UC-7 @story:US-1
  Rule: Broken evidence blocks
    Actor: the calling agent
    Boundary: the base evidence manifest and records
    Trigger: a commit with malformed or inconsistent evidence
    Precondition: the evidence exists but cannot be trusted
    Success: the review blocks as not_proven with the exact reason
    Step: request | the agent runs git commit
    Step: reject | the gate reports not_proven
    Branch: broken-evidence | reject | the manifest or records fail validation | the review blocks as not_proven | end
    ScenarioRef: broken-evidence | SCEN-uc-8
    @id:SCEN-uc-8 @AC-5.2
    Scenario: Broken evidence is not trusted
      Given a malformed manifest or a hash mismatch
      When the commit is attempted
      Then the review blocks as not_proven

  @case:UC-8 @story:US-1
  Rule: Consumer repositories are migrated
    Actor: the owner
    Boundary: the 12 registered repositories
    Trigger: the mandatory release delivery
    Precondition: each repository either needs a manifest or an owner waiver
    Success: every repository has a valid manifest or an owner waiver
    Step: audit | the owner lists the registered repositories
    Step: migrate | each repository receives a manifest or a waiver
    Branch: consumer-migration | migrate | a registered repository lacks evidence | the repository has a manifest or an owner waiver | end
    ScenarioRef: consumer-migration | SCEN-uc-9
    @id:SCEN-uc-9 @AC-10.1
    Scenario: No silent opt-in remains
      Given the 12 registered repositories
      When the mandatory release is delivered
      Then each repository has a valid manifest or an owner waiver

  @case:UC-9 @story:US-1
  Rule: The journal and stage accounting include the evidence
    Actor: the calling agent
    Boundary: the review journal and the run record
    Trigger: two base evidence sets over one tree
    Precondition: the review key includes the evidence identity
    Success: the journal key differs and the evidence stage appears in the stage table and token accounting
    Step: request | the review runs over the two evidence sets
    Step: compare | the journal keys and the stage table are compared
    Branch: journal-accounting | compare | two base evidence sets over one tree | the journal key differs and the evidence stage is accounted | end
    ScenarioRef: journal-accounting | SCEN-uc-10
    @id:SCEN-uc-10 @AC-9.1
    Scenario: The evidence stage is accounted
      Given two base evidence sets and one tree
      When the review runs
      Then the journal key differs
      And the evidence stage appears in the stage table and token accounting
