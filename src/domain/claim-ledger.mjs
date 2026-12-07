// Environment claims in a reviewer report. A statement that a provider, service, tool or account is
// unavailable is evidence only when it carries the exact target, the probe that was run and the
// output that probe returned. A claim without a probe is `unknown`: it is recorded, never treated as
// proof that the target is absent, and it never becomes a finding.

const CLAIM_PATTERNS = [
  /\b(?:provider|model|service|tool|mcp(?:\s+server)?|command|account|subscription)\b[^.\n]{0,60}\b(?:is|are|was|were)?\s*(?:down|unavailable|dead|expired|ended|missing|not running|not available)\b/i,
  /\bunknown\s+tool\b/i,
  /\b(?:no|zero|0)\s+(?:accounts?|models?|providers?)\b/i,
];

const FIELD = /^(?:[-*]\s+)?(?:\*\*)?(claim|target|probe|scope)(?:\*\*)?\s*:\s*(.*)$/i;
const HEADING = /^#{1,6}\s+environment claims\s*$/i;
const FENCE = /^\s*(?:```|~~~)/;

/** A probe needs a command and an observed result, separated by an arrow. */
export function probeHasOutput(probe) {
  if (typeof probe !== 'string') return false;
  const flat = probe.replace(/\s+/g, ' ').trim();
  if (!flat) return false;
  const match = /(?:^|\s)(?:->|=>|\u2192)\s*(\S[\s\S]*)$/.exec(flat);
  return Boolean(match && match[1].trim());
}

/**
 * Reads the environment claims of a Markdown report.
 *
 * Inside an `Environment claims` section each top-level bullet (or paragraph) supplies `claim`,
 * `target`, `probe` and `scope`. An entry with all four fields and a probe that carries its output is
 * `probed: true`. Everything else is a diagnostic. Outside that section, an environment claim is
 * accepted only when the same line names a probe and its output; otherwise it is a diagnostic.
 *
 * @param {string} markdown
 * @returns {{ claims: Array<{ claim: string, target: string, probe: string, scope: string, probed: boolean }>, diagnostics: string[] }}
 */
export function readEnvironmentClaims(markdown) {
  const text = typeof markdown === 'string' ? markdown : '';
  const lines = text.split(/\r?\n/);
  const claims = [];
  const diagnostics = [];
  let inLedger = false;
  let fenced = false;
  let entry = null;

  const finish = () => {
    if (!entry) return;
    const missing = ['claim', 'target', 'probe', 'scope'].filter(field => !entry[field]);
    if (missing.length > 0) {
      diagnostics.push(`environment claim missing ${missing.join(', ')}: ${entry.claim || '(unnamed claim)'}`);
    } else if (!probeHasOutput(entry.probe)) {
      diagnostics.push(`environment claim without probe output: ${entry.claim}`);
    } else {
      claims.push({ ...entry, probed: true });
    }
    entry = null;
  };

  for (const line of lines) {
    if (FENCE.test(line)) {
      fenced = !fenced;
      continue;
    }
    if (fenced) continue;
    if (HEADING.test(line.trim())) {
      finish();
      inLedger = true;
      continue;
    }
    if (/^#{1,6}\s+/.test(line)) {
      finish();
      inLedger = false;
      continue;
    }
    if (inLedger) {
      const field = FIELD.exec(line.trim());
      if (field) {
        const key = field[1].toLowerCase();
        if (key === 'claim' && entry && entry.claim) finish();
        entry ??= {};
        entry[key] = field[2].trim();
        continue;
      }
      if (/^[-*]\s+/.test(line.trim())) {
        finish();
        entry = {};
        continue;
      }
      if (line.trim() === '') {
        finish();
        continue;
      }
    }
    if (CLAIM_PATTERNS.some(pattern => pattern.test(line))) {
      const visible = line.trim();
      const probedOnLine = /\bprobe\s*:/i.test(visible) && probeHasOutput(visible);
      if (!probedOnLine) diagnostics.push(`environment claim without probe: ${visible}`);
    }
  }
  finish();
  return { claims, diagnostics: [...new Set(diagnostics)] };
}
