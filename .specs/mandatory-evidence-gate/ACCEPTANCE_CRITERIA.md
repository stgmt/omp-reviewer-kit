# Acceptance criteria

Status: DRAFT

## AC-1.1 — No manifest blocks before the model

Given a repository whose base revision has no `evidence/manifest.json` and no waiver, when a caller commits a code or documentation change, then the hook refuses with `review: EVIDENCE_REQUIRED` and exits non-zero without starting a model.

## AC-2.1 — Documentation is included
Given the same repository, when the only staged change is a documentation or specification file, then the hook refuses with `EVIDENCE_REQUIRED` (variant A).

## AC-3.1 — Pre-model refusal
Given a repository whose base revision has no `evidence/manifest.json` and no waiver, when a caller commits a code or documentation change, then the hook refuses before any model with `review: EVIDENCE_REQUIRED`, prints the changed paths, the required files, the schema, the sha256 rule and the bootstrap commands, and no model or provider request is started.

## AC-5.1 — Valid manifest runs the evidence stage

Given a base revision with a valid manifest and records, when a caller commits a conflicting test, then the evidence stage runs and the review blocks with `evidence contradicted: E1` and the exact pair in the report.

## AC-6.1 — Owner waiver allows the review

Given a base revision with an owner-approved waiver inside `evidence/manifest.json`, when a caller commits a code or documentation change, then the review proceeds without the evidence stage and the report records the waiver and its scope.

## AC-4.1 — Staged evidence and waiver are rejected

Given a staged `evidence/manifest.json`, `evidence/records.md` or waiver mutation, when a caller commits, then the review blocks with the staged-evidence reason and a staged waiver cannot enable the review.

## AC-7.1 — Scope must cover every changed path

Given a valid manifest whose scope does not cover a changed path, when a caller commits that path, then the hook refuses with `EVIDENCE_REQUIRED` naming the uncovered paths.

## AC-8.1 — Bootstrap flow

Given no evidence, when the calling agent runs `--evidence init`, fills measured records, commits only the evidence into a base commit and repeats the original commit, then the review proceeds with the valid evidence and the journal key changes.

## AC-5.2 — Broken evidence blocks

Given a malformed manifest, a foreign schema, a hash mismatch or missing records in the base revision, when a caller commits, then the review blocks as `not_proven` with the exact reason.

## AC-9.1 — Journal and stage accounting

Given two base evidence sets and one tree, when the review runs, then the journal key differs and the evidence stage appears in the stage table and token accounting.

## AC-10.1 — Consumer migration

Given the 12 registered repositories, when the mandatory release is delivered, then each repository has a valid manifest or an owner waiver; a repository without either is reported as blocked, not silently skipped.

## BDD coverage

```json
{
  "schema": "omp-spec-kit/bdd-coverage@1",
  "outcomes": {
    "no-manifest-blocks": {
      "requirements": [
        "FR-1"
      ],
      "criteria": [
        "AC-1.1"
      ],
      "rule": "UC-1",
      "outcome": "no-manifest-blocks",
      "approvedSourceSha256": "17b2764d505866a0502c67287295462e2ad65473b3582ee70c51b0da90d377c0",
      "approvedExamples": [
        {
          "ref": "SCEN-uc-1",
          "sha256": "6f309a96b6883079eaf3e2c3309ee7cc64da30767089badeb67d6f5549eff0bd"
        }
      ]
    },
    "docs-only-blocks": {
      "requirements": [
        "FR-2"
      ],
      "criteria": [
        "AC-2.1"
      ],
      "rule": "UC-1",
      "outcome": "docs-only-blocks",
      "approvedSourceSha256": "4150fc945e6fcf4a5f041d585c54a139db869009cfa76937bed20fc4363fd0af",
      "approvedExamples": [
        {
          "ref": "SCEN-uc-2",
          "sha256": "cb168228ee61db14e5c033854dc24ca0ae5cbb1533ff09fca2bb778070877e69"
        }
      ]
    },
    "pre-model-ux": {
      "requirements": [
        "FR-3"
      ],
      "criteria": [
        "AC-3.1"
      ],
      "rule": "UC-1",
      "outcome": "pre-model-ux",
      "approvedSourceSha256": "b55f9651443a2664a81739eb96c78530fc2053e3decce00072c52cac9e021723",
      "approvedExamples": [
        {
          "ref": "SCEN-uc-11",
          "sha256": "e131e681301b0616a3870ffbea054d351aff4adfdda663a7b58363b9cd15f172"
        }
      ]
    },
    "valid-manifest-conflict": {
      "requirements": [
        "FR-5"
      ],
      "criteria": [
        "AC-5.1"
      ],
      "rule": "UC-2",
      "outcome": "valid-manifest-conflict",
      "approvedSourceSha256": "5b939dde9879f9af73ac5960b96860a658d6ba7542c88e5058d16d331503cdc4",
      "approvedExamples": [
        {
          "ref": "SCEN-uc-3",
          "sha256": "7340fd35d1738a4212a6e7827b9dbb3c93de4f0b596befdb13afba1e003e67d1"
        }
      ]
    },
    "owner-waiver": {
      "requirements": [
        "FR-6"
      ],
      "criteria": [
        "AC-6.1"
      ],
      "rule": "UC-3",
      "outcome": "owner-waiver",
      "approvedSourceSha256": "42347ef7c8391e1d0ba12d99d86b017bf0b53c7854788eff8cbe33edc11264da",
      "approvedExamples": [
        {
          "ref": "SCEN-uc-4",
          "sha256": "7ca4eb1c9d4079e56b92c4e91f1b3ef8b4e647556c422ebd146212c231b57ff7"
        }
      ]
    },
    "staged-evidence-rejected": {
      "requirements": [
        "FR-4"
      ],
      "criteria": [
        "AC-4.1"
      ],
      "rule": "UC-4",
      "outcome": "staged-evidence-rejected",
      "approvedSourceSha256": "f8fa616e8f99c87e46030e4c9bdc1cbb7d5330bcf904349c43cb404cc6604f4f",
      "approvedExamples": [
        {
          "ref": "SCEN-uc-5",
          "sha256": "fee8702e45742760afa42f0a925800fdcdd0348ca6bac0579aed92e1bac316c0"
        }
      ]
    },
    "scope-miss": {
      "requirements": [
        "FR-7"
      ],
      "criteria": [
        "AC-7.1"
      ],
      "rule": "UC-5",
      "outcome": "scope-miss",
      "approvedSourceSha256": "ce29550b65450281e2fcf1cfd42d17b81d050dc875fe7925562892b8ff011942",
      "approvedExamples": [
        {
          "ref": "SCEN-uc-6",
          "sha256": "3410ea1d96bdf0a043438b5b037b823d2b6c6e3ab1e3b6b6328f0305cc94b433"
        }
      ]
    },
    "bootstrap": {
      "requirements": [
        "FR-8"
      ],
      "criteria": [
        "AC-8.1"
      ],
      "rule": "UC-6",
      "outcome": "bootstrap",
      "approvedSourceSha256": "a8875e8fe56ed9235d7d57ddf3920e6aba2b3a2513e786eb046272a01c314cc3",
      "approvedExamples": [
        {
          "ref": "SCEN-uc-7",
          "sha256": "092fc019103a30a2a2cb2c5cbb62b7dc130f0a8823a7b9fe29284230ac0bc542"
        }
      ]
    },
    "broken-evidence": {
      "requirements": [
        "FR-5"
      ],
      "criteria": [
        "AC-5.2"
      ],
      "rule": "UC-7",
      "outcome": "broken-evidence",
      "approvedSourceSha256": "5ff8a505ae4b0b38d0c2ca60a17d091630716116c08c67b2ee264023d9375080",
      "approvedExamples": [
        {
          "ref": "SCEN-uc-8",
          "sha256": "5a25e9f405ce234c3168af52d60deace99513dad91400c3b897a929743b32ea6"
        }
      ]
    },
    "consumer-migration": {
      "requirements": [
        "FR-10"
      ],
      "criteria": [
        "AC-10.1"
      ],
      "rule": "UC-8",
      "outcome": "consumer-migration",
      "approvedSourceSha256": "3272f5f19972bb9917d70408e163bacea299ee15379aac0c199433c3fbbaefa8",
      "approvedExamples": [
        {
          "ref": "SCEN-uc-9",
          "sha256": "019f01205a1c0feedfd8090f32c661ae15a3dca8b94fa3f07dc83c85bc618566"
        }
      ]
    },
    "journal-accounting": {
      "requirements": [
        "FR-9"
      ],
      "criteria": [
        "AC-9.1"
      ],
      "rule": "UC-9",
      "outcome": "journal-accounting",
      "approvedSourceSha256": "c16360aa667f407ab37608e839af0dbb2385450b2224ea2ca0d1c1c92db86f88",
      "approvedExamples": [
        {
          "ref": "SCEN-uc-10",
          "sha256": "b06fcdeabad40afcb81dc5a72bc19ce597b293d164955bfdebe91936e852a634"
        }
      ]
    }
  },
  "scopes": {
    "evidence-mandatory": {
      "requirements": [
        "FR-1",
        "FR-2"
      ],
      "outcomes": [
        "no-manifest-blocks",
        "docs-only-blocks"
      ]
    },
    "pre-model-ux": {
      "requirements": [
        "FR-3"
      ],
      "outcomes": [
        "pre-model-ux"
      ]
    },
    "evidence-trust": {
      "requirements": [
        "FR-4"
      ],
      "outcomes": [
        "staged-evidence-rejected"
      ]
    },
    "evidence-valid": {
      "requirements": [
        "FR-5"
      ],
      "outcomes": [
        "valid-manifest-conflict",
        "broken-evidence"
      ]
    },
    "evidence-waiver": {
      "requirements": [
        "FR-6"
      ],
      "outcomes": [
        "owner-waiver"
      ]
    },
    "evidence-scope": {
      "requirements": [
        "FR-7"
      ],
      "outcomes": [
        "scope-miss"
      ]
    },
    "ux-bootstrap": {
      "requirements": [
        "FR-8"
      ],
      "outcomes": [
        "bootstrap"
      ]
    },
    "verdict-journal": {
      "requirements": [
        "FR-9"
      ],
      "outcomes": [
        "journal-accounting"
      ]
    },
    "migration-release": {
      "requirements": [
        "FR-10"
      ],
      "outcomes": [
        "consumer-migration"
      ]
    }
  }
}
```
