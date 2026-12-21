/**
 * Causal fold: the journal read under ADR 0071's merge semantics.
 *
 * Today's store folds `.trellis/ops.json` in file order, so when two local
 * writers fork the chain (KRN-521), whichever op landed later in the file wins
 * and the other write disappears without a trace. This module reads the same
 * ops the way ADR 0071 specifies, and reports what file order hides:
 *
 * - **Stamp.** A hybrid logical clock over each op's signed `timestamp`:
 *   `max(timestamp, 1 + max(parent clocks))`, tie-broken by op hash, then by
 *   the fact's position in the op (ADR 0071 decision 2).
 * - **Resolution.** Last writer wins per `(e, a, v)` cell, delete included. A
 *   `one` assert also hides every value stamped before it (decision 1).
 * - **Causality.** An op observed exactly its ancestors in the recorded tree:
 *   `previousHash` for v1 ops, `parents[]` for v2 (decision 3).
 * - **Conflicts.** Per `one` slot, the heads are writes no later write
 *   observed. A head the resolved cells contradict is a loser (decision 5).
 * - **Entity deletes.** A tombstone hides every cell of the entity stamped
 *   before it; a later write re-creates the entity (decision 6).
 *
 * Read-only and derived: nothing here writes, and nothing reads it to build
 * state. It is the reference the kernel's read path moves onto, and its counts
 * match the independent Rust replay in `lab/research/nomic-core` (`tree`).
 *
 * Cardinality is not declared on attribute entities yet (KRN-522), so `one`
 * defaults to "every attribute except the known multi-valued ones", the same
 * rule the replay uses.
 *
 * @module trellis/vcs
 */

import { decompose } from './decompose.js';
import type { VcsOp } from './types.js';

/**
 * The attribute of an entity tombstone fact (ADR 0071 decision 6). A retract
 * with this attribute hides every cell of the entity stamped before it.
 */
export const DELETE_ATTRIBUTE = '*';

/** Attributes that hold a set today. Everything else is read as `one`. */
export const MULTI_VALUED_ATTRIBUTES: ReadonlySet<string> = new Set(['labels', 'tags']);

export type FactValue = string | number | boolean;

/** One fact of an op, in the order the op applies it. */
export interface CausalFact {
  e: string;
  a: string;
  v: FactValue;
  /** `false` for a retract. */
  assert: boolean;
}

/** The parts of an op the fold needs. */
export interface CausalOp {
  hash: string;
  /** Parent hashes. Empty for a root. */
  parents: string[];
  /** Wall-clock ms the writer signed. */
  time: number;
  agentId?: string;
  timestamp?: string;
  facts: CausalFact[];
}

/** A stamp: HLC, then op hash, then fact position. Totally ordered. */
export interface Stamp {
  clock: number;
  op: string;
  seq: number;
}

export function compareStamps(x: Stamp, y: Stamp): number {
  if (x.clock !== y.clock) return x.clock < y.clock ? -1 : 1;
  if (x.op !== y.op) return x.op < y.op ? -1 : 1;
  return x.seq - y.seq;
}

/** A write that resolution overrode, with enough provenance to act on it. */
export interface LosingWrite {
  value: FactValue;
  /** `false` when the losing write was a retract that a concurrent assert outlived. */
  assert: boolean;
  op: string;
  agentId?: string;
  timestamp?: string;
}

export interface SlotReading {
  e: string;
  a: string;
  /** The newest live value under the HLC, if any. */
  value?: FactValue;
  /** Concurrent writes the resolved value contradicts, oldest first. */
  losers: LosingWrite[];
}

interface Cell {
  stamp: Stamp;
  present: boolean;
  value: FactValue;
}

interface Head {
  stamp: Stamp;
  value: FactValue;
  assert: boolean;
  index: number;
}

interface Slot {
  e: string;
  a: string;
  cells: Map<string, Cell>;
  cleared?: Stamp;
  heads: Head[];
}

const valueKey = (v: FactValue): string => `${typeof v}:${String(v)}`;

/** Adapt journal ops: decompose each into facts, retracts before asserts. */
export function causalOpsFromJournal(ops: readonly VcsOp[]): CausalOp[] {
  return ops.map((op) => {
    const d = decompose(op);
    const facts: CausalFact[] = [];
    for (const e of d.deleteEntities) facts.push({ e, a: DELETE_ATTRIBUTE, v: '', assert: false });
    for (const f of d.deleteFacts) facts.push({ e: f.e, a: f.a, v: f.v as FactValue, assert: false });
    for (const f of d.addFacts) facts.push({ e: f.e, a: f.a, v: f.v as FactValue, assert: true });
    const parents = Array.isArray(op.parents)
      ? op.parents
      : op.previousHash
        ? [op.previousHash]
        : [];
    const time = Date.parse(op.timestamp);
    return {
      hash: op.hash,
      parents,
      time: Number.isFinite(time) ? time : 0,
      agentId: op.agentId,
      timestamp: op.timestamp,
      facts,
    };
  });
}

export interface CausalFoldOptions {
  /** Fold only facts about entities this accepts. Default: every entity. */
  entity?: (e: string) => boolean;
  /** Whether an attribute is single-valued. Default: not in `MULTI_VALUED_ATTRIBUTES`. */
  one?: (a: string) => boolean;
}

/**
 * The journal's tree, its HLC, and ancestor tests. Built once per read; the
 * fold over any subset of entities reuses it.
 */
export class CausalIndex {
  readonly ops: readonly CausalOp[];
  readonly clock: number[];
  /** Parent indexes per op, only those earlier in the file. */
  readonly parents: number[][];
  private readonly tin: number[] = [];
  private readonly tout: number[] = [];
  private readonly tree: boolean;
  /** Ops with more than one child: where writers forked the chain. */
  readonly forkPoints: number;
  /** Ops nothing descends from. */
  readonly heads: number;
  /** Ops whose wall clock was at or behind a parent's stamp (the HLC bumps these). */
  readonly bumped: number;

  constructor(ops: readonly CausalOp[]) {
    this.ops = ops;
    const n = ops.length;
    const at = new Map<string, number>();
    ops.forEach((op, i) => {
      if (!at.has(op.hash)) at.set(op.hash, i);
    });

    this.clock = new Array<number>(n).fill(0);
    this.parents = [];
    const children: number[][] = Array.from({ length: n }, () => []);
    const roots: number[] = [];
    let tree = true;
    let bumped = 0;
    for (let i = 0; i < n; i++) {
      // A parent can only be observed if it was written first; anything else is
      // a reference to an op this journal does not hold.
      const ps = ops[i].parents
        .map((h) => at.get(h))
        .filter((p): p is number => p !== undefined && p < i);
      this.parents.push(ps);
      if (ps.length > 1) tree = false;
      if (ps.length === 0) roots.push(i);
      let floor = -Infinity;
      for (const p of ps) {
        children[p].push(i);
        floor = Math.max(floor, this.clock[p] + 1);
      }
      if (ps.length && ops[i].time < floor) bumped++;
      this.clock[i] = Math.max(ops[i].time, floor);
    }
    this.tree = tree;
    this.forkPoints = children.filter((c) => c.length > 1).length;
    this.heads = children.filter((c) => c.length === 0).length;
    this.bumped = bumped;

    // Euler tour: O(1) ancestor tests on a tree. A DAG (v2 merges) walks instead.
    if (tree) {
      let t = 0;
      for (const r of roots) {
        const stack: Array<[number, boolean]> = [[r, false]];
        while (stack.length) {
          const [v, done] = stack.pop()!;
          if (done) {
            this.tout[v] = t++;
            continue;
          }
          this.tin[v] = t++;
          stack.push([v, true]);
          for (let k = children[v].length - 1; k >= 0; k--) stack.push([children[v][k], false]);
        }
      }
    }
  }

  stamp(i: number, seq = 0): Stamp {
    return { clock: this.clock[i], op: this.ops[i].hash, seq };
  }

  /** Whether op `j` is a strict ancestor of op `i`: `i`'s writer had seen `j`. */
  observed(j: number, i: number): boolean {
    if (j === i || j > i) return false;
    if (this.tree) return this.tin[j] <= this.tin[i] && this.tout[i] <= this.tout[j];
    const seen = new Set<number>();
    const stack = [...this.parents[i]];
    while (stack.length) {
      const k = stack.pop()!;
      if (k === j) return true;
      if (k < j || seen.has(k)) continue;
      seen.add(k);
      stack.push(...this.parents[k]);
    }
    return false;
  }

  /** Fold the ops, in file order, under ADR 0071's semantics. */
  fold(opts: CausalFoldOptions = {}): CausalState {
    const wants = opts.entity ?? (() => true);
    const one = opts.one ?? ((a: string) => !MULTI_VALUED_ATTRIBUTES.has(a));
    const slots = new Map<string, Slot>();
    const deleted = new Map<string, Stamp>();
    for (let i = 0; i < this.ops.length; i++) {
      const facts = this.ops[i].facts;
      for (let seq = 0; seq < facts.length; seq++) {
        const f = facts[seq];
        if (!wants(f.e)) continue;
        if (f.a === DELETE_ATTRIBUTE) {
          if (!f.assert) {
            const at = this.stamp(i, seq);
            const prior = deleted.get(f.e);
            if (!prior || compareStamps(at, prior) > 0) deleted.set(f.e, at);
          }
          continue;
        }
        const key = `${f.e}\u0000${f.a}`;
        let slot = slots.get(key);
        if (!slot) {
          slot = { e: f.e, a: f.a, cells: new Map(), heads: [] };
          slots.set(key, slot);
        }
        const at = this.stamp(i, seq);
        const vk = valueKey(f.v);
        const cell = slot.cells.get(vk);
        if (!cell || compareStamps(at, cell.stamp) >= 0) {
          slot.cells.set(vk, { stamp: at, present: f.assert, value: f.v });
        }
        if (one(f.a)) {
          if (f.assert && (!slot.cleared || compareStamps(at, slot.cleared) > 0)) slot.cleared = at;
          // Heads are per op: drop what this op has seen, and its own earlier
          // write to the slot, then add this write.
          slot.heads = slot.heads.filter((h) => h.index !== i && !this.observed(h.index, i));
          slot.heads.push({ stamp: at, value: f.v, assert: f.assert, index: i });
        }
      }
    }
    return new CausalState(this, slots, deleted);
  }
}

export class CausalState {
  constructor(
    private readonly index: CausalIndex,
    private readonly slots: Map<string, Slot>,
    private readonly deleted: Map<string, Stamp> = new Map(),
  ) {}

  private live(slot: Slot): Cell[] {
    const floor = this.deleted.get(slot.e);
    const out: Cell[] = [];
    for (const c of slot.cells.values()) {
      if (!c.present) continue;
      if (slot.cleared && compareStamps(c.stamp, slot.cleared) < 0) continue;
      if (floor && compareStamps(c.stamp, floor) <= 0) continue;
      out.push(c);
    }
    return out;
  }

  /** Entities whose newest tombstone hides every cell they have. */
  tombstoned(): string[] {
    const out: string[] = [];
    for (const e of this.deleted.keys()) {
      if (!this.entity(e).some((r) => r.value !== undefined)) out.push(e);
    }
    return out.sort();
  }

  private read(slot: Slot): SlotReading {
    const live = this.live(slot);
    const visible = new Set(live.map((c) => valueKey(c.value)));
    const newest = live.reduce<Cell | undefined>(
      (best, c) => (!best || compareStamps(c.stamp, best.stamp) > 0 ? c : best),
      undefined,
    );
    const losers = slot.heads
      .filter((h) => visible.has(valueKey(h.value)) !== h.assert)
      .sort((x, y) => compareStamps(x.stamp, y.stamp))
      .map((h) => {
        const op = this.index.ops[h.index];
        return {
          value: h.value,
          assert: h.assert,
          op: op.hash,
          ...(op.agentId ? { agentId: op.agentId } : {}),
          ...(op.timestamp ? { timestamp: op.timestamp } : {}),
        };
      });
    return { e: slot.e, a: slot.a, ...(newest ? { value: newest.value } : {}), losers };
  }

  /** The resolved reading of one slot. */
  slot(e: string, a: string): SlotReading | undefined {
    const s = this.slots.get(`${e}\u0000${a}`);
    return s ? this.read(s) : undefined;
  }

  /** Slots of one entity, attribute order. */
  entity(e: string): SlotReading[] {
    const out: SlotReading[] = [];
    for (const s of this.slots.values()) if (s.e === e) out.push(this.read(s));
    return out.sort((x, y) => x.a.localeCompare(y.a));
  }

  /** Every slot with losers. */
  conflicts(): SlotReading[] {
    const out: SlotReading[] = [];
    for (const s of this.slots.values()) {
      const r = this.read(s);
      if (r.losers.length) out.push(r);
    }
    return out.sort((x, y) => x.e.localeCompare(y.e) || x.a.localeCompare(y.a));
  }
}

/**
 * Conflicts on one entity, read from a journal. Builds the index, folds only
 * that entity's facts, and returns the slots whose resolved value overrode a
 * concurrent write.
 */
export function entityConflicts(ops: readonly VcsOp[], entityId: string): SlotReading[] {
  const index = new CausalIndex(causalOpsFromJournal(ops));
  return index
    .fold({ entity: (e) => e === entityId })
    .entity(entityId)
    .filter((r) => r.losers.length > 0);
}
