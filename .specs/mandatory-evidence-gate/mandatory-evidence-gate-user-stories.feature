@feature1
Feature: Mandatory evidence gate — user stories
  As the owner, I want every commit to carry measured evidence or an explicit waiver, so that a test cannot contradict reality unnoticed.

  @story:US-1
  Rule: The calling agent must provide evidence
    Actor: the calling agent
    Goal: provide measured evidence before the commit
    Benefit: no test can contradict measured reality unnoticed
    Outcome: no-manifest-blocks | the hook refuses with EVIDENCE_REQUIRED and no model starts
    ScenarioRef: no-manifest-blocks | SCEN-us-1
    @id:SCEN-us-1
    Scenario: The calling agent must provide evidence
      Given a base revision without evidence/manifest.json and without a waiver
      When the agent commits a code or documentation change
      Then the hook refuses with EVIDENCE_REQUIRED before any model
      And the agent receives the exact bootstrap commands

  @story:US-2
  Rule: The owner can waive evidence explicitly
    Actor: the owner
    Goal: allow a repository without measured evidence to proceed
    Benefit: the mandatory gate stays explicit and time-bounded
    Outcome: owner-waiver | the review proceeds without the evidence stage and records the waiver
    ScenarioRef: owner-waiver | SCEN-us-2
    @id:SCEN-us-2
    Scenario: The owner can waive evidence explicitly
      Given a base revision with an owner-approved waiver inside evidence/manifest.json
      When the agent commits a code or documentation change
      Then the review proceeds without the evidence stage
      And the report records the waiver and its scope
