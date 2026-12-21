// A tree identifies bytes, not the commit that may publish them. Keep the
// transaction identity independent of paths, task prose and mutable branch names.
export class CommitSnapshot {
  constructor({ headOid, treeOid, mergeHead }) {
    this.headOid = headOid;
    this.treeOid = treeOid;
    this.mergeHead = mergeHead;
    Object.freeze(this);
  }

  get parents() {
    if (this.headOid === null) return [];
    return this.mergeHead ? [this.headOid, this.mergeHead] : [this.headOid];
  }

  get keyParts() {
    // Keep the null base of an unborn branch explicit in durable keys.
    return this.mergeHead ? [...this.parents, this.treeOid] : [this.headOid, this.treeOid];
  }

  matches(other) {
    return this.headOid === other?.headOid && this.treeOid === other?.treeOid && this.mergeHead === other?.mergeHead;
  }

  confirms(tree, parents) {
    return this.treeOid === tree && this.parents.join(' ') === parents;
  }
}
