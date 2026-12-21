// Shared value object for what each stage prompt and verifier plan reads. Prompt builders and
// question assembly consume this one normalized shape instead of restating a hand-copied bundle.
export class StageInputs {
  constructor(options = {}) {
    this.input = options.input;
    this.scout = options.scout;
    this.lane = options.lane;
    this.budget = options.budget;
    this.authorContext = options.authorContext;
    this.hunters = options.hunters;
    this.coverageGaps = options.coverageGaps;
    this.duplicates = options.duplicates;
    this.profile = options.profile;
    this.maintainability = options.maintainability;
    this.verifier = options.verifier;
    this.evidence = options.evidence;
    this.lanes = options.lanes;
    this.hasCandidate = options.hasCandidate;
    this.objections = options.objections;
    this.prior = options.prior;
    this.fileClasses = options.fileClasses;
    this.testHarness = options.testHarness;
    this.snapshotDir = options.snapshotDir;
    this.candidatePath = options.candidatePath;
    this.policy = options.policy;
  }

  static from(value) {
    return value instanceof StageInputs ? value : new StageInputs(value ?? {});
  }
}
