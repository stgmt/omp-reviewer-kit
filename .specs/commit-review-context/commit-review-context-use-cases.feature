Feature: Commit context recovery and evidence

  @case:UC-1 @story:US-1
  Rule: Recover the effective tree of a stopped Git attempt
    Actor: Repository committer
    Boundary: Git pre-commit
    Trigger: Commit one modified tracked path with no attachment
    Precondition: Another path is staged outside the partial commit
    Success: The same command with context reaches existing review
    Step: request | Read the frozen request from the stopped attempt
    Step: attach | Submit the response by request ID
    Step: retry | Repeat the same Git command

    @id:SCEN-context-recovered-partial @feature2 @AC-2.1
    Scenario: A partial commit can recover the diff after Git rolls back its temporary index
      Given an unrelated path is staged and a modified tracked path is selected for a partial commit
      When Git attempts the partial commit without a matching response
      Then the hook refuses the attempt before starting the runtime without changing HEAD
      And the recovered request diff contains the selected path but not the unrelated staged path
      When the caller attaches the response and retries the same command
      Then the hook starts the existing review

    @id:SCEN-context-source-recovery @feature2 @AC-2.1
    Scenario: A source checkout recovers a request without using an older installed plugin
      Given the hook uses the source checkout's launcher and the installed plugin cannot recover context
      When Git stops because there is no attached answer
      Then the printed recovery command opens the frozen request through the source launcher

    @id:SCEN-context-stale-retry @feature3 @AC-3.1
    Scenario: Staged content or the submitted response changes
      Given a review for a staged tree and an author response
      When the staged tree or the response is replaced
      Then a prior PASS cannot authorize the new state

    @id:SCEN-context-late-replacement @feature3 @AC-3.1
    Scenario: Audit files are being prepared when the answer is replaced
      Given a matching staged tree and attachment with a reusable passing review
      When another submission replaces the answer while the host prepares the final audit files
      Then the host refuses the attempt with CONTEXT_CHANGED
      And it publishes no passing report or run record

    @id:SCEN-context-relative-index @feature2 @AC-2.1
    Scenario: A direct launcher starts in a subdirectory with a relative alternate index
      Given the default index and the alternate index stage different files
      When the launcher reviews the attached alternate-index tree from the subdirectory
      Then its final admission uses the same alternate index tree

    @id:SCEN-context-unusable-citation @feature4 @AC-4.1
    Scenario: A verifier cites a line that exists only in the working tree
      Given a verifier observation labels a sourced task requirement as met
      When the cited line is absent from the frozen Git tree
      Then the report marks the task requirement unproven without changing the code-review verdict

    @id:SCEN-context-malformed-advice @feature4 @AC-4.1
    Scenario: Malformed advice does not invalidate the code review
      Given a verifier returns valid code-review decisions
      When it includes a malformed task observation
      Then the code-review decisions are still usable and the task observation remains unproven

    @id:SCEN-context-unknown-intent @feature4 @AC-4.1
    Scenario: The caller cannot source the original decision
      Given the response gives a reason why intent is unavailable
      When the hook runs the normal staged review
      Then the report does not claim that task completeness was verified
