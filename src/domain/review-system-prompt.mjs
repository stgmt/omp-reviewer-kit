import path from 'node:path';

const REVIEW_ROLES = new Set([
  'review-context-scout', 'review-risk-hunter', 'review-finding-verifier', 'reviewer-kit',
]);
const SNAPSHOT_LABEL = 'The staged snapshot directory is ';
const RELATIVE_HEADER = '<file path="./AGENTS.md">';

// OMP renders file contents verbatim. A line resembling a header inside the
// preceding file is not a boundary. Accept only the pinned project-prompt layout.
function rootHeaderLine(lines, rootPath) {
  const start = lines.indexOf('<repo-rules>');
  const end = lines.indexOf('</repo-rules>');
  const close = lines.indexOf('</project-context>');
  if (start < 1 || end <= start || close <= end ||
      lines.lastIndexOf('<project-context>') !== 0 || close !== lines.lastIndexOf('</project-context>') ||
      start !== lines.lastIndexOf('<repo-rules>') || end !== lines.lastIndexOf('</repo-rules>') ||
      lines[start + 1] !== 'MUST follow these context files for all tasks:') return -1;

  let root = -1;
  let inFile = false;
  for (let i = start + 2; i < end; i++) {
    const line = lines[i];
    if (inFile) {
      if (line === '</file>') inFile = false;
      else if (line.startsWith('<file ')) return -1;
    } else {
      const file = /^<file path="([^"<>]+)">$/.exec(line);
      if (!file) return -1;
      if (file[1] === rootPath) root = i;
      // Reject a second spelling of the same label (relative, dot segments,
      // or different case on Windows). Never follow links out of the snapshot.
      else if (path.relative(rootPath, path.resolve(path.dirname(rootPath), file[1])) === '') return -1;
      inFile = true;
    }
  }
  return inFile ? -1 : root;
}

// Called only for a live native snapshot. Change one display label in the
// per-turn override, leaving OMP's base prompt and the absolute task path intact.
export function stableReviewSystemPrompt({ systemPrompt, prompt }, { cwd, agent }) {
  if (agent?.kind !== 'sub' || !REVIEW_ROLES.has(agent.name)) return undefined;
  if (typeof cwd !== 'string' || !path.isAbsolute(cwd) || path.normalize(cwd) !== cwd ||
      /[<>&"\x00-\x1f]/u.test(cwd) || typeof prompt !== 'string') return undefined;
  const labels = prompt.split(/\r?\n/, 8).filter(line => line.startsWith(SNAPSHOT_LABEL));
  if (labels.length !== 1 || labels[0] !== SNAPSHOT_LABEL + cwd) return undefined;
  if (!Array.isArray(systemPrompt) || !systemPrompt.every(block => typeof block === 'string')) return undefined;

  const rootPath = path.join(cwd, 'AGENTS.md');
  const header = `<file path="${rootPath}">`;
  const projects = systemPrompt.filter(block => block.startsWith('<project-context>\n'));
  if (projects.length !== 1 || systemPrompt.some(block => block.includes(RELATIVE_HEADER))) return undefined;
  const [project] = projects;
  if (project.indexOf(header) !== project.lastIndexOf(header) ||
      systemPrompt.some(block => block !== project && block.includes(header))) return undefined;
  const lines = project.split('\n');
  const index = rootHeaderLine(lines, rootPath);
  if (index < 0) return undefined;
  lines[index] = RELATIVE_HEADER;
  return systemPrompt.map(block => block === project ? lines.join('\n') : block);
}
