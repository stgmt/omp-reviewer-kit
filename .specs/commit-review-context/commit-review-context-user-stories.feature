Feature: Context for commit review

  @story:US-1
  Rule: A committer can supply task context without always failing the first attempt
    Actor: Repository committer
    Goal: Attach sourced task context to the effective staged change
    Benefit: The existing review starts without unnecessary retries
    Covers: FR-1, FR-2
    Outcome: prepared | First Git attempt enters existing review
    ScenarioRef: prepared | SCEN-context-pre-attached

    @id:SCEN-context-pre-attached @feature1 @AC-1.1
    Scenario: A valid attachment is prepared before committing
      Given a real Git repository with a reviewable staged change and a matching attachment
      When the committer runs git commit for the staged tree
      Then the installed hook starts the existing review without requesting context
