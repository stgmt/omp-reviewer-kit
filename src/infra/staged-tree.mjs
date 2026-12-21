// A staged tree is an identity plus an invocation context. Tree reads derive from that owner
// instead of threading repo/env/treeOid through each evidence module separately.
import { GitContext } from './git-context.mjs';

export class StagedTree {
  constructor(options = {}) {
    this.git = GitContext.from(options);
    this.treeOid = options.treeOid;
  }

  static from(value) {
    return value instanceof StagedTree ? value : new StagedTree(value ?? {});
  }

  get repo() {
    return this.git.repo;
  }

  get env() {
    return this.git.env;
  }

  run(args, maxBuffer) {
    return this.git.run(args, maxBuffer);
  }

  /** Resolve regular blobs by mode and exact path; no filters or symlink targets are evidence. */
  async lines(file) {
    const entry = await this.run(['--literal-pathspecs', 'ls-tree', '-z', this.treeOid, '--', file]);
    const match = /^100(?:644|755) blob ([a-f0-9]+)\t([^\0]+)\0$/u.exec(entry.toString('utf8'));
    if (match?.[2] !== file) return [];
    const bytes = await this.run(['cat-file', 'blob', match[1]], 4 * 1024 * 1024);
    return bytes.includes(0) ? [] : new TextDecoder('utf-8', { fatal: true }).decode(bytes).split(/\r?\n/u);
  }
}
