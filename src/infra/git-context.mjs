// One owner for the repository/process identity Git commands run under. Callers state the
// operation they need; the invocation policy and environment hardening live here.
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const DEFAULT_BUFFER = 512 * 1024 * 1024;
const TEXT_BUFFER = 8 * 1024 * 1024;

/**
 * A Git invocation context. It owns the repository path and environment a command runs with,
 * not a review decision: every mode is a thin, explicit adapter over one child-process policy.
 */
export class GitContext {
  constructor(options = {}) {
    this.repo = options.repo;
    this.env = options.env ?? options.environment ?? process.env;
  }

  static from(value) {
    return value instanceof GitContext ? value : new GitContext(value ?? {});
  }

  /** Staged-index Git: never lazy-fetch, never rewrite line endings, return raw bytes. */
  async run(args, maxBuffer = DEFAULT_BUFFER) {
    const command = execFileAsync('git', [
      '--no-replace-objects', '-c', 'core.autocrlf=false', '-c', 'core.eol=lf', ...args,
    ], {
      cwd: this.repo,
      env: this.env,
      encoding: 'buffer',
      maxBuffer,
      windowsHide: true,
    });
    command.child.stdin.end();
    return (await command).stdout;
  }

  /** Read-only history lookup with UTF-8 text output. */
  textSync(args, maxBuffer = TEXT_BUFFER) {
    return execFileSync('git', ['-C', this.repo, ...args], {
      encoding: 'utf8', maxBuffer, env: this.env,
    });
  }

  /** Batched object reads: only exact IDs enter --batch, with lazy fetch and protocols disabled. */
  batch(args, input = '', maxBuffer = DEFAULT_BUFFER) {
    return new Promise((resolve, reject) => {
      const child = execFile('git', ['--no-replace-objects', ...args], {
        cwd: this.repo,
        env: { ...this.env, GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '' },
        windowsHide: true, encoding: 'buffer', timeout: 8000, maxBuffer,
      }, (error, stdout) => error ? reject(error) : resolve(stdout));
      // A child that exits before its stdin EOF write raises EPIPE on Unix; its exit status and
      // the exact output-length checks decide success. A truncated batch still fails below.
      child.stdin?.on('error', () => {});
      child.stdin?.end(input);
    });
  }
}

export const GIT_BUFFER = DEFAULT_BUFFER;
