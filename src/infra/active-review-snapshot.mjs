import { repoIdentity } from './repo-identity.mjs';

// The extension can be loaded from a different installation than the host. Share
// the live leases within this process only, never through an inherited setting.
const active = Symbol.for('omp-reviewer-kit.active-review-snapshots.v1');
const entry = 'OMP_REVIEW_KIT_NATIVE_ENTRY';

export function nativeHostEnvironment(env, host) {
  return { ...env, [entry]: host };
}

export function beginReviewSnapshot(dir) {
  const leases = process[active] ??= new Set();
  const lease = { directory: repoIdentity(dir) };
  leases.add(lease);
  return () => {
    if (leases.delete(lease) && !leases.size) delete process[active];
  };
}

export function isActiveReviewSnapshot(cwd) {
  const leases = process[active];
  if (!leases?.size || !process.env[entry]) return false;
  const host = repoIdentity(process.env[entry]);
  if (!host || host !== repoIdentity(process.argv[1])) return false;
  const directory = repoIdentity(cwd);
  return Boolean(directory) && [...leases].some(lease => lease.directory === directory);
}
