// Only refreshed *.inputs.json files assert facts about this exact tree. An
// untouched historical fixture can legitimately describe an earlier revision.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';

const ALGORITHM = 'sha256(path NUL sha256 NUL bytes LF), paths code-point sorted';
const SHA = /^[a-f0-9]{64}$/u;
import { isGitOid } from '../infra/git-index-identity.mjs';
const MiB = 1024 * 1024;
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const label = file => JSON.stringify(file.slice(0, 256));

// Feed only full object IDs from the tree to --batch. No pathspecs, revisions
// supplied by a manifest, checkout filters, textconv or replacement objects.
function git({ repo, env }, args, input, maxBuffer) {
  return new Promise((resolve, reject) => {
    const child = execFile('git', ['--no-replace-objects', ...args], {
      cwd: repo, env: { ...(env ?? process.env), GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '' },
      windowsHide: true, encoding: 'buffer', timeout: 8000, maxBuffer,
    }, (error, stdout) => error ? reject(error) : resolve(stdout));
    // A child that never reads stdin (ls-tree) may exit before the EOF write
    // lands; on Linux that write raises EPIPE even for empty input. The exit
    // code and the exact-output checks in blobs() decide the result, so a
    // stdin write error must not reject an otherwise successful command. A
    // truncated batch still fails the length check below.
    child.stdin?.on('error', () => {});
    child.stdin?.end(input);
  });
}

function utf8(bytes) {
  const text = bytes.toString('utf8');
  if (!Buffer.from(text).equals(bytes)) throw new Error('Invalid UTF-8');
  return text;
}

async function inventory(input) {
  if (!isGitOid(input.treeOid)) throw new Error('Invalid tree');
  const bytes = await git(input, ['ls-tree', '-r', '-z', '-l', input.treeOid], '', 8 * MiB);
  const files = new Map();
  for (const row of utf8(bytes).split('\0')) {
    if (!row) continue;
    const tab = row.indexOf('\t');
    const [mode, type, oid, size] = row.slice(0, tab).split(/ +/u);
    const file = row.slice(tab + 1);
    if (tab < 0 || !isGitOid(oid) || files.has(file)) throw new Error('Invalid tree record');
    const regular = type === 'blob' && (mode === '100644' || mode === '100755');
    files.set(file, regular ? { oid, size: Number(size) } : null);
  }
  return files;
}

async function blobs(input, records, budget) {
  const unique = new Map(records.map(row => [row.oid, row.size]));
  const result = new Map();
  if (!unique.size) return result;
  let length = 0;
  for (const [oid, size] of unique) {
    if (!Number.isSafeInteger(size) || size < 0 || (budget -= size) < 0) throw new Error('Blob budget exceeded');
    length += `${oid} blob ${size}\n`.length + size + 1;
  }
  const bytes = await git(input, ['cat-file', '--batch'], [...unique.keys()].join('\n') + '\n', length);
  if (bytes.length !== length) throw new Error('Incomplete batch');
  let offset = 0;
  for (const [oid, size] of unique) {
    const header = `${oid} blob ${size}\n`;
    if (bytes.toString('utf8', offset, offset + header.length) !== header) throw new Error('Unexpected blob');
    offset += header.length;
    result.set(oid, bytes.subarray(offset, offset + size));
    offset += size;
    if (bytes[offset++] !== 10) throw new Error('Invalid delimiter');
  }
  return result;
}

function validEntry(row) {
  return typeof row?.path === 'string' && row.path.length <= 4096 && !/[\p{Cc}\\:]/u.test(row.path)
    && !row.path.split('/').some(part => !part || part === '.' || part === '..')
    && Number.isSafeInteger(row.bytes) && row.bytes >= 0 && typeof row.sha256 === 'string' && SHA.test(row.sha256);
}

export async function inspectInputManifests(input) {
  const names = [...new Set(input.changedPaths.filter(file => file.endsWith('.inputs.json')))];
  const problems = [];
  let skipped = 0;
  let checked = 0;
  if (!names.length) return { problems, checked, skipped };
  try {
    if (names.length > 40) throw new Error('Manifest limit exceeded');
    const files = await inventory(input);
    const manifests = await blobs(input, names.map(file => files.get(file)).filter(Boolean), 4 * MiB);
    const pending = [];
    let rows = 0;
    for (const name of names) {
      const source = label(name);
      if (!files.has(name)) { skipped++; continue; }
      if (!files.get(name)) { problems.push(`${source}: expected a regular manifest blob`); continue; }
      let data;
      try { data = JSON.parse(utf8(manifests.get(files.get(name).oid))); }
      catch { problems.push(`${source}: invalid UTF-8 JSON`); continue; }
      if (data?.algorithm !== ALGORITHM || typeof data.schema !== 'string' || !/^[^\s@]+@1$/u.test(data.schema)) {
        skipped++;
        continue;
      }
      if (!Array.isArray(data.entries) || (rows += data.entries.length) > 10000) {
        problems.push(`${source}: expected entries within the 10000 input limit`);
        continue;
      }
      const aggregate = createHash('sha256');
      let previous = Buffer.alloc(0);
      let valid = true;
      for (const [index, row] of data.entries.entries()) {
        const key = validEntry(row) && Buffer.from(row.path);
        // UTF-8 byte order preserves Unicode scalar order, unlike UTF-16 sort.
        if (!key || key.toString() !== row.path || previous.compare(key) >= 0) {
          problems.push(`${source}: invalid, duplicate or unordered entries[${index}]`);
          valid = false;
          break;
        }
        previous = key;
        aggregate.update(`${row.path}\0${row.sha256}\0${row.bytes}\n`);
        const file = files.get(row.path);
        if (!file) problems.push(`${source}: ${label(row.path)} missing or not a regular blob`);
        else pending.push({ source, row, file });
      }
      if (valid && aggregate.digest('hex') !== data.aggregateSha256) problems.push(`${source}: aggregateSha256 mismatch`);
    }
    const contents = await blobs(input, pending.map(item => item.file), 32 * MiB);
    const hashes = new Map();
    for (const { source, row, file } of pending) {
      if (!hashes.has(file.oid)) hashes.set(file.oid, sha(contents.get(file.oid)));
      checked++;
      if (row.bytes !== file.size || row.sha256 !== hashes.get(file.oid)) {
        problems.push(`${source}: ${label(row.path)} bytes/sha256 mismatch; regenerate from the staged inputs`);
      }
    }
  } catch {
    problems.push('Cannot verify input manifests: unavailable Git objects, invalid tree or scan limits exceeded (8 MiB listing, 4 MiB manifests, 32 MiB inputs)');
  }
  return { problems, checked, skipped };
}
