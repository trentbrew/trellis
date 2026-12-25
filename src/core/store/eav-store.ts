/**
 * EAV-based Datalog Engine with Path-Aware Ingestor
 *
 * Core types and fact storage for schema-agnostic data processing.
 * Inlined from trellis-core for single-package publish.
 *
 * @module trellis/core
 */

export type Atom = string | number | boolean | Date | EntityRef;
export type EntityRef = string;

/**
 * Where an asserted value came from (ADR 0021 §2).
 *
 * A deliberate subset of SemType's source shape — `authors`, `location.uri`,
 * and the three timestamps. Every field is optional: a source that only knows
 * its URI is still worth recording.
 */
export interface Source {
  authors?: string[];
  location?: { uri: string };
  loadedAt?: string;
  firstPublished?: string;
  lastUpdated?: string;
}

/**
 * Value-level provenance (ADR 0021 §2).
 *
 * Carries only what cannot be derived from the op. Actor provenance
 * (`actorType`/`origin`/`createdById`) is *not* denormalized here — a fact
 * belongs to exactly one op, so its actor is the op's. `confidence` and
 * `sources` genuinely vary per-fact within a single op, so they live here.
 */
export interface FactMeta {
  /** [0,1], SemType-aligned. */
  confidence?: number;
  /** SemType value-node requirement. */
  dataTypeId?: string;
  sources?: Source[];
}

export interface Fact {
  e: string; // entity
  a: string; // attribute (JSONPath)
  v: Atom; // value
  /**
   * Optional value-level provenance. Rides inside `facts[]`, which is inside
   * the hash preimage — so it is tamper-evident for free.
   */
  meta?: FactMeta;
}

export interface Link {
  e1: string; // source entity
  a: string; // relationship attribute
  e2: string; // target entity
}

/**
 * What an attribute's values look like. `array`: the kernel stores an array value
 * as one atom (it doesn't split it into a fact per element), and no literal pattern
 * matches it. `mixed`: more than one kind, or a non-array object.
 */
export type AttributeValueType =
  | 'string'
  | 'number'
  | 'boolean'
  | 'date'
  | 'array'
  | 'mixed';

export interface CatalogEntry {
  attribute: string;
  type: AttributeValueType;
  cardinality: 'one' | 'many';
  distinctCount: number;
  examples: Atom[];
  min?: number;
  max?: number;
}

/**
 * An attribute's current shape, read from the facts in the store right now (not
 * the incrementally kept `CatalogEntry`, which never forgets a deleted value).
 */
export interface AttributeShape {
  attribute: string;
  type: AttributeValueType;
  /** `many` when some entity holds more than one fact for the attribute. */
  cardinality: 'one' | 'many';
  /** Entities holding the attribute, within the scope asked about. */
  entityCount: number;
  /**
   * Every value is a single string, number, boolean or date atom, one per entity:
   * a literal pattern `[?e attr value]` sees exactly what an equality test would.
   * Observed, not declared: a later write can break it.
   */
  scalar: boolean;
}

const SCALAR_TYPES = new Set<AttributeValueType>([
  'string',
  'number',
  'boolean',
  'date',
]);

export interface QueryTraceEntry {
  goal: string;
  bindingsCount: number;
  durationMs: number;
}

export interface QueryResult {
  bindings: Record<string, Atom>[];
  executionTime: number;
  plan?: string;
  trace?: QueryTraceEntry[];
}

/**
 * Path-aware JSON flattener
 * Converts nested JSON into attribute-value pairs with dot notation
 */
export function* flatten(obj: any, base = ''): Generator<[string, any]> {
  if (Array.isArray(obj)) {
    for (const v of obj) {
      yield* flatten(v, base);
    }
  } else if (obj && typeof obj === 'object') {
    for (const [k, v] of Object.entries(obj)) {
      yield* flatten(v, base ? `${base}.${k}` : k);
    }
  } else {
    yield [base, obj];
  }
}

/**
 * Convert JSON entity to EAV facts
 */
export function jsonEntityFacts(
  entityId: string,
  root: any,
  type: string,
): Fact[] {
  const facts: Fact[] = [{ e: entityId, a: 'type', v: type }];

  for (const [a, v] of flatten(root)) {
    if (v === undefined || v === null) continue;

    if (Array.isArray(v)) {
      for (const el of v) {
        facts.push({ e: entityId, a, v: el as any });
      }
    } else if (typeof v === 'object') {
      // Handled by flatten recursion
    } else {
      facts.push({ e: entityId, a, v: v as any });
    }
  }

  return facts;
}

/**
 * One index bucket. A singleton is stored as a bare fact index; it is promoted
 * to a Set only when a second fact lands on the same key, and demoted back when
 * deletion leaves one. This keeps the common one-fact-per-(entity,attr) case free
 * of Set allocations (d840d47).
 */
export type IndexBucket = number | Set<number>;

function addToIndex(
  index: Map<string, Map<string, IndexBucket>>,
  k1: string,
  k2: string,
  factIdx: number,
): void {
  let inner = index.get(k1);
  if (!inner) {
    inner = new Map();
    index.set(k1, inner);
  }
  const existing = inner.get(k2);
  if (existing === undefined) {
    inner.set(k2, factIdx);
  } else if (typeof existing === 'number') {
    if (existing !== factIdx) {
      inner.set(k2, new Set([existing, factIdx]));
    }
  } else {
    existing.add(factIdx);
  }
}

function removeFromIndex(
  index: Map<string, Map<string, IndexBucket>>,
  k1: string,
  k2: string,
  factIdx: number,
): void {
  const inner = index.get(k1);
  if (!inner) return;
  const existing = inner.get(k2);
  if (existing === undefined) return;
  if (typeof existing === 'number') {
    if (existing === factIdx) {
      inner.delete(k2);
      if (inner.size === 0) index.delete(k1);
    }
  } else {
    existing.delete(factIdx);
    if (existing.size === 0) {
      inner.delete(k2);
      if (inner.size === 0) index.delete(k1);
    } else if (existing.size === 1) {
      const only = existing.values().next().value!;
      inner.set(k2, only);
    }
  }
}

/**
 * In-memory EAV triple store
 */
export class EAVStore {
  private facts: Fact[] = [];
  /** Slots freed by `deleteFacts`, reused by `addFacts`. Length == tombstone count. */
  private freeIndices: number[] = [];
  private links: Link[] = [];
  private catalog: Map<string, CatalogEntry> = new Map();

  // Indexes for fast lookups (singletons stored as bare number to avoid JSSet overhead)
  private eavIndex: Map<string, Map<string, IndexBucket>> = new Map();
  private aevIndex: Map<string, Map<string, IndexBucket>> = new Map();
  private aveIndex: Map<string, Map<string, IndexBucket>> = new Map();

  // Link indexes for graph queries
  private linkIndex: Map<string, Map<string, Set<string>>> = new Map(); // e1 -> a -> e2s
  private linkReverseIndex: Map<string, Map<string, Set<string>>> = new Map(); // e2 -> a -> e1s
  private linkAttrIndex: Map<string, Set<[string, string]>> = new Map(); // a -> [(e1, e2)]

  // Distinct value tracking
  private distinct = new Map<string, Set<string>>(); // attr -> set of valueKey

  addFacts(facts: Fact[]): void {
    for (let i = 0; i < facts.length; i++) {
      const fact = facts[i];
      if (fact) {
        // Deduplication: skip if (e, a, v) already exists
        if (this.hasFact(fact.e, fact.a, fact.v)) {
          continue;
        }
        const idx =
          this.freeIndices.length > 0
            ? this.freeIndices.pop()!
            : this.facts.length;
        this.facts[idx] = fact;
        this.updateIndexes(fact, idx);
        this.updateCatalog(fact);
      }
    }
  }

  /**
   * Check if a fact already exists in the store.
   */
  private hasFact(entity: string, attribute: string, value: Atom): boolean {
    const valueKey = this.valueKey(value);
    const bucket = this.aveIndex.get(attribute)?.get(valueKey);
    if (bucket === undefined) return false;

    if (typeof bucket === 'number') {
      const fact = this.facts[bucket];
      return Boolean(fact && fact.e === entity && fact.a === attribute);
    }
    // A common value (e.g. type=FileNode) can have one bucket entry per entity,
    // which made bulk loads quadratic. Walk the entity's own, usually tiny, bucket.
    const own = this.eavIndex.get(entity)?.get(attribute);
    if (own === undefined) return false;
    if (typeof own === 'number') return bucket.has(own);
    if (own.size < bucket.size) {
      for (const idx of own) if (bucket.has(idx)) return true;
      return false;
    }
    for (const idx of bucket) {
      const fact = this.facts[idx];
      if (fact && fact.e === entity && fact.a === attribute) {
        return true;
      }
    }
    return false;
  }

  addLinks(links: Link[]): void {
    for (const link of links) {
      this.links.push(link);
      this.updateLinkIndexes(link);
    }
  }

  /**
   * Delete facts and recycle their backing slots.
   *
   * A deleted fact leaves a tombstone and its index is pushed to `freeIndices`;
   * the next `addFacts` reuses that slot instead of growing the array, so edit
   * churn no longer inflates the store. Reuse is also why `getAllFacts()` is not
   * chronological — index reads are unaffected because `removeFromIndex` demotes
   * a two-element Set back to a bare index.
   */
  deleteFacts(factsToDelete: Fact[]): void {
    for (const fact of factsToDelete) {
      // Find the fact index
      const valueKey = this.valueKey(fact.v);
      const bucket = this.aveIndex.get(fact.a)?.get(valueKey);
      if (bucket === undefined) continue;

      let foundIdx = -1;
      if (typeof bucket === 'number') {
        const storedFact = this.facts[bucket];
        if (storedFact && storedFact.e === fact.e && storedFact.a === fact.a) {
          foundIdx = bucket;
        }
      } else {
        for (const idx of bucket) {
          const storedFact = this.facts[idx];
          if (storedFact && storedFact.e === fact.e && storedFact.a === fact.a) {
            foundIdx = idx;
            break;
          }
        }
      }

      if (foundIdx !== -1) {
        this.facts[foundIdx] = undefined as any;
        this.freeIndices.push(foundIdx);

        // Remove from indexes and prune empty buckets
        removeFromIndex(this.eavIndex, fact.e, fact.a, foundIdx);
        removeFromIndex(this.aevIndex, fact.a, fact.e, foundIdx);
        removeFromIndex(this.aveIndex, fact.a, valueKey, foundIdx);
      }
    }
  }

  deleteLinks(linksToDelete: Link[]): void {
    for (const link of linksToDelete) {
      // Find and remove from main links list
      const initialLen = this.links.length;
      this.links = this.links.filter(
        (l) => !(l.e1 === link.e1 && l.a === link.a && l.e2 === link.e2),
      );

      if (this.links.length < initialLen) {
        // Remove from indexes
        this.linkIndex.get(link.e1)?.get(link.a)?.delete(link.e2);
        this.linkReverseIndex.get(link.e2)?.get(link.a)?.delete(link.e1);

        const attrPairs = this.linkAttrIndex.get(link.a);
        if (attrPairs) {
          for (const pair of attrPairs) {
            if (pair[0] === link.e1 && pair[1] === link.e2) {
              attrPairs.delete(pair);
              break;
            }
          }
        }
      }
    }
  }

  private updateIndexes(fact: Fact, index: number): void {
    addToIndex(this.eavIndex, fact.e, fact.a, index);
    addToIndex(this.aevIndex, fact.a, fact.e, index);
    addToIndex(this.aveIndex, fact.a, this.valueKey(fact.v), index);
  }

  private updateLinkIndexes(link: Link): void {
    // Forward index: e1 -> a -> e2s
    if (!this.linkIndex.has(link.e1)) {
      this.linkIndex.set(link.e1, new Map());
    }
    const e1Attrs = this.linkIndex.get(link.e1)!;
    if (!e1Attrs.has(link.a)) {
      e1Attrs.set(link.a, new Set());
    }
    e1Attrs.get(link.a)!.add(link.e2);

    // Reverse index: e2 -> a -> e1s
    if (!this.linkReverseIndex.has(link.e2)) {
      this.linkReverseIndex.set(link.e2, new Map());
    }
    const e2Attrs = this.linkReverseIndex.get(link.e2)!;
    if (!e2Attrs.has(link.a)) {
      e2Attrs.set(link.a, new Set());
    }
    e2Attrs.get(link.a)!.add(link.e1);

    // Attribute index: a -> [(e1, e2)]
    if (!this.linkAttrIndex.has(link.a)) {
      this.linkAttrIndex.set(link.a, new Set());
    }
    this.linkAttrIndex.get(link.a)!.add([link.e1, link.e2]);
  }

  private valueKey(v: Atom): string {
    if (v instanceof Date) return `date:${v.toISOString()}`;
    return `${typeof v}:${v}`;
  }

  private updateCatalog(fact: Fact): void {
    const entry = this.catalog.get(fact.a) || {
      attribute: fact.a,
      type: this.inferType(fact.v),
      cardinality: 'one',
      distinctCount: 0,
      examples: [],
    };

    // Update type (may become 'mixed')
    const factType = this.inferType(fact.v);
    if (entry.type !== factType && entry.type !== 'mixed') {
      entry.type = 'mixed';
    }

    // Update cardinality (if we see multiple values for same entity+attribute)
    const entityAttrs = this.eavIndex.get(fact.e)?.get(fact.a);
    if (typeof entityAttrs === 'object' && entityAttrs.size > 1) {
      entry.cardinality = 'many';
    }

    // Update distinct count
    const k = this.valueKey(fact.v);
    const s =
      this.distinct.get(fact.a) ||
      (this.distinct.set(fact.a, new Set()), this.distinct.get(fact.a)!);
    s.add(k);
    entry.distinctCount = s.size;

    // Update examples (keep first 5)
    if (entry.examples.length < 5 && !entry.examples.includes(fact.v)) {
      entry.examples.push(fact.v);
    }

    // Update numeric ranges
    if (typeof fact.v === 'number') {
      entry.min = Math.min(entry.min ?? fact.v, fact.v);
      entry.max = Math.max(entry.max ?? fact.v, fact.v);
    }

    this.catalog.set(fact.a, entry);
  }

  private inferType(v: Atom): AttributeValueType {
    if (typeof v === 'string') return 'string';
    if (typeof v === 'number') return 'number';
    if (typeof v === 'boolean') return 'boolean';
    if (v instanceof Date) return 'date';
    // Atom excludes arrays, but the kernel stores array values as one atom.
    if (Array.isArray(v as unknown)) return 'array';
    return 'mixed';
  }

  // Query methods
  getFactsByEntity(entity: string): Fact[] {
    const indices = this.eavIndex.get(entity);
    if (!indices) return [];

    const result: Fact[] = [];
    for (const bucket of indices.values()) {
      if (typeof bucket === 'number') {
        const fact = this.facts[bucket];
        if (fact) result.push(fact);
      } else {
        for (const idx of bucket) {
          const fact = this.facts[idx];
          if (fact) result.push(fact);
        }
      }
    }
    return result;
  }

  getFactsByAttribute(attribute: string): Fact[] {
    const indices = this.aevIndex.get(attribute);
    if (!indices) return [];

    const result: Fact[] = [];
    for (const bucket of indices.values()) {
      if (typeof bucket === 'number') {
        const fact = this.facts[bucket];
        if (fact) result.push(fact);
      } else {
        for (const idx of bucket) {
          const fact = this.facts[idx];
          if (fact) result.push(fact);
        }
      }
    }
    return result;
  }

  getFactsByValue(attribute: string, value: Atom): Fact[] {
    const bucket = this.aveIndex.get(attribute)?.get(this.valueKey(value));
    if (bucket === undefined) return [];

    if (typeof bucket === 'number') {
      const fact = this.facts[bucket];
      return fact ? [fact] : [];
    }
    const result: Fact[] = [];
    for (const idx of bucket) {
      const fact = this.facts[idx];
      if (fact) result.push(fact);
    }
    return result;
  }

  getCatalog(): CatalogEntry[] {
    return Array.from(this.catalog.values());
  }

  getCatalogEntry(attribute: string): CatalogEntry | undefined {
    return this.catalog.get(attribute);
  }

  /**
   * The shape of every attribute held by entities of `type` (all entities when
   * omitted), computed from current facts. `type` itself is left out.
   */
  describeAttributes(type?: string): AttributeShape[] {
    const entities =
      type === undefined
        ? [...this.eavIndex.keys()]
        : this.getFactsByValue('type', type).map((fact) => fact.e);

    const seen = new Map<
      string,
      { types: Set<AttributeValueType>; many: boolean; entityCount: number }
    >();
    for (const entity of entities) {
      for (const [attribute, bucket] of this.eavIndex.get(entity) ?? []) {
        if (attribute === 'type') continue;
        let live = 0;
        let shape = seen.get(attribute);
        const visit = (idx: number) => {
          const fact = this.facts[idx];
          if (!fact) return;
          if (!shape) {
            shape = { types: new Set(), many: false, entityCount: 0 };
            seen.set(attribute, shape);
          }
          shape.types.add(this.inferType(fact.v));
          live++;
        };
        if (typeof bucket === 'number') {
          visit(bucket);
        } else {
          for (const idx of bucket) visit(idx);
        }
        if (!shape || live === 0) continue;
        shape.entityCount++;
        if (live > 1) shape.many = true;
      }
    }

    return [...seen.entries()]
      .map(([attribute, { types, many, entityCount }]) => ({
        attribute,
        type: types.size === 1 ? [...types][0]! : 'mixed',
        cardinality: many ? ('many' as const) : ('one' as const),
        entityCount,
        scalar: !many && [...types].every((t) => SCALAR_TYPES.has(t)),
      }))
      .sort((a, b) => a.attribute.localeCompare(b.attribute));
  }

  /**
   * All live facts.
   *
   * Ordering: backing-array order, which is **not chronological** once slots are
   * recycled. `deleteFacts` frees a slot and `addFacts` reuses the lowest freed
   * index, so a newly added fact can appear before an older surviving one here.
   * Unfiltered index reads (`getFactsByEntity` / `ByAttribute` / `ByValue`) stay
   * chronological; only this method and `snapshot()` expose array order.
   * Pinned by `test/core/eav-store-contracts.test.ts`.
   */
  getAllFacts(): Fact[] {
    return this.facts.filter((f): f is Fact => f !== undefined);
  }

  getAllLinks(): Link[] {
    return [...this.links];
  }

  getLinksByEntity(entity: string): Link[] {
    const results: Link[] = [];
    const forwardLinks = this.linkIndex.get(entity);
    if (forwardLinks) {
      for (const [attr, targets] of forwardLinks) {
        for (const target of targets) {
          results.push({ e1: entity, a: attr, e2: target });
        }
      }
    }
    const reverseLinks = this.linkReverseIndex.get(entity);
    if (reverseLinks) {
      for (const [attr, sources] of reverseLinks) {
        for (const source of sources) {
          results.push({ e1: source, a: attr, e2: entity });
        }
      }
    }
    return results;
  }

  getLinksByAttribute(attribute: string): Link[] {
    const results: Link[] = [];
    const links = this.linkAttrIndex.get(attribute);
    if (links) {
      for (const [e1, e2] of links) {
        results.push({ e1, a: attribute, e2 });
      }
    }
    return results;
  }

  getLinksByEntityAndAttribute(entity: string, attribute: string): Link[] {
    const results: Link[] = [];
    const attrs = this.linkIndex.get(entity);
    if (attrs) {
      const targets = attrs.get(attribute);
      if (targets) {
        for (const target of targets) {
          results.push({ e1: entity, a: attribute, e2: target });
        }
      }
    }
    return results;
  }

  /**
   * Store statistics.
   *
   * `totalFacts` counts **live** facts: it subtracts the tombstoned slots that
   * `deleteFacts` leaves behind. Before d840d47 it returned the backing-array
   * length and over-counted by one per deleted fact (a 3-fact store that
   * deleted 1 reported 4 total). Surfaced by `src/ui/server.ts` stats panels.
   */
  getStats() {
    return {
      totalFacts: this.facts.length - this.freeIndices.length,
      totalLinks: this.links.length,
      uniqueEntities: this.eavIndex.size,
      uniqueAttributes: this.aevIndex.size,
      catalogEntries: this.catalog.size,
    };
  }

  /**
   * Creates a serializable snapshot of the current store state.
   *
   * Ordering: same caveat as `getAllFacts()` — facts are emitted in backing-array
   * order, so after slot reuse this is not chronological. Emitted bytes are
   * therefore not stable across delete+add sequences; nothing hashes them today.
   */
  snapshot(): { facts: Fact[]; links: Link[]; catalog: CatalogEntry[] } {
    return {
      facts: this.facts.filter((f) => f !== undefined),
      links: [...this.links],
      catalog: this.getCatalog(),
    };
  }

  /**
   * Restores the store state from a snapshot and rebuilds all indexes.
   */
  restore(snapshot: {
    facts: Fact[];
    links: Link[];
    catalog: CatalogEntry[];
  }): void {
    // Clear current state
    this.facts = [];
    this.freeIndices = [];
    this.links = [];
    this.catalog.clear();
    this.eavIndex.clear();
    this.aevIndex.clear();
    this.aveIndex.clear();
    this.linkIndex.clear();
    this.linkReverseIndex.clear();
    this.linkAttrIndex.clear();
    this.distinct.clear();

    // Re-add data. addFacts rebuilds the catalog from the facts themselves; the
    // snapshot's copy may describe values that were since deleted, so it isn't used.
    this.addFacts(snapshot.facts);
    this.addLinks(snapshot.links);
  }
}
