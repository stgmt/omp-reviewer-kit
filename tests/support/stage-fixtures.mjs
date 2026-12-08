import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

// One definition of a completed native stage result and of a passing reviewer yield, shared by the
// suite. These are the shapes `evaluateReview` reads; a change to one of them must reach every test
// that builds a review, and a single owner is what makes that mechanical instead of six-file work.

/** A base-revision owner waiver: unit tests exercise the review, not the mandatory evidence gate. */
export const BASE_EVIDENCE_WAIVER = {
  schema: 'review-evidence@1',
  scope: ['**'],
  source: 'owner-waived',
  waiver: {
    owner: 'test fixture',
    reason: 'unit tests exercise the review, not the mandatory evidence gate',
    scope: ['**'],
    expiry: '2099-01-01',
  },
};

/**
 * Seeds the base revision of a fixture repository with an owner waiver, so the review runs without
 * an evidence stage. Call before staging the base commit; add the evidence path to that commit.
 *
 * @param {string} repo
 * @returns {Promise<void>}
 */
export async function seedEvidenceWaiver(repo) {
  const dir = path.join(repo, 'evidence');
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'manifest.json'), `${JSON.stringify(BASE_EVIDENCE_WAIVER, null, 2)}\n`);
}

/**
 * @param {string} agent
 * @param {object} data
 * @param {{ role?: string|null, model?: string|null, durationMs?: number, tokens?: number, requests?: number }} [extra]
 * @returns {object}
 */
export function completed(agent, data, extra = {}) {
  return {
    agent,
    exitCode: 0,
    aborted: false,
    structuredStatus: 'valid',
    data,
    ...extra,
  };
}

/**
 * @param {string} [text]
 * @returns {{ exitCode: number, aborted: boolean, yieldStatus: string, text: string }}
 */
export function reviewerPass(text = '## Review\n\nREVIEW_RESULT=PASS') {
  return { exitCode: 0, aborted: false, yieldStatus: 'success', text };
}

/**
 * The engine OMP's library would provide, reduced to what the native stage runner needs: it records
 * the working directory the session was created in and the abort signal handed to each native call.
 * `initCwds` is how a test proves which directory the review's stages actually run in.
 *
 * @param {{ execute: (id: string, params: object) => Promise<unknown> }} input
 * @returns {{ engine: object, initCwds: string[], abortSignals: Array<AbortSignal|undefined> }}
 */
export function createStubEngine({ execute }) {
  const initCwds = [];
  const abortSignals = [];
  const engine = {
    Settings: {
      init: async ({ cwd }) => {
        initCwds.push(cwd);
        return { overlay: overlayed => ({ overlayed }) };
      },
    },
    discoverAuthStorage: async () => 'auth',
    ModelRegistry: class {
      async refresh() {}
    },
    SessionManager: {
      create: () => ({
        setSessionName: async () => {},
        ensureOnDisk: async () => {},
        getSessionFile: () => 'session.jsonl',
        getSessionId: () => 'sid',
        getArtifactsDir: () => 'artifacts',
        getArtifactManager: () => 'artifact-manager',
      }),
    },
    EventBus: class {},
    MAIN_AGENT_ID: 'main',
    TaskTool: {
      create: async () => ({
        execute: async (id, params, signal) => {
          abortSignals.push(signal);
          return execute(id, params);
        },
      }),
    },
  };
  return { engine, initCwds, abortSignals };
}
