/**
 * Invariants and the entanglement graph they induce.
 *
 * An invariant names the fields it reads. That list is not documentation: it
 * decides which commits re-check the invariant, and which fields count as
 * jointly constrained. Two fields appearing together in any invariant are
 * entangled, and entanglement is transitive, so fields form connected
 * components over the invariant spans.
 *
 * Entanglement is why this module can refuse a merge that every individual
 * write validated cleanly. A value for one field in a group is only meaningful
 * relative to the current values of the rest of the group, so a write to one
 * member is checked against the whole group rather than against itself alone.
 *
 * The view handed to a check is a proxy that throws on any field the invariant
 * did not declare. A check that quietly read an extra field would stop being
 * re-evaluated exactly when that field changes, which is the failure this
 * module exists to prevent, and it would be invisible in review.
 */

import { BlackboardError, fail, type Value } from './types.js';

export type InvariantView = { readonly [field: string]: Value | undefined };

export interface Invariant {
  /** Unique, and quoted verbatim in refusals, so make it read like a rule. */
  readonly name: string;
  /** Every field the check reads. Reading outside this list is refused at check time. */
  readonly fields: readonly string[];
  /** True when satisfied, or a sentence explaining the violation. */
  check(view: InvariantView): true | string;
}

export interface EntanglementGroup {
  readonly fields: readonly string[];
  readonly invariants: readonly string[];
}

export interface InvariantGraph {
  readonly all: readonly Invariant[];
  readonly byField: ReadonlyMap<string, readonly Invariant[]>;
  readonly groupOf: ReadonlyMap<string, EntanglementGroup>;
}

export function compileInvariants(declared: readonly string[], invariants: readonly Invariant[]): InvariantGraph {
  const declaredSet = new Set(declared);
  const names = new Set<string>();
  const byField = new Map<string, Invariant[]>();
  for (const field of declared) byField.set(field, []);

  for (const invariant of invariants) {
    const name = invariant?.name;
    if (typeof name !== 'string' || name.length === 0) {
      fail('badConfig', {}, `An invariant was declared without a name. The name is what a refused commit reports back to the agent, so an unnamed invariant produces a refusal nobody can act on. Give every invariant a short name that states the rule, such as "refunded-order-owes-nothing".`);
    }
    if (names.has(name)) {
      fail('badConfig', { invariant: name }, `Two invariants are both named "${name}". A refusal identifies an invariant by name only, so duplicate names make it impossible to tell which rule a commit broke. Rename one of them.`);
    }
    names.add(name);

    if (typeof invariant.check !== 'function') {
      fail('badConfig', { invariant: name }, `Invariant "${name}" has no check function. An invariant with no check accepts every state, which is worse than no invariant at all, because the entanglement it declares implies the state is being verified. Supply a check that returns true or an explanation.`);
    }
    if (!Array.isArray(invariant.fields) || invariant.fields.length === 0) {
      fail('badConfig', { invariant: name }, `Invariant "${name}" declares no fields. The declared fields decide which commits re-check the invariant, so an empty list means it is never checked. List every field the check reads.`);
    }

    const local = new Set<string>();
    for (const field of invariant.fields) {
      if (!declaredSet.has(field)) {
        fail('badConfig', { invariant: name, field }, `Invariant "${name}" names field "${field}", which is not declared on this blackboard. An invariant over a field that does not exist reads undefined forever and silently passes. Declared fields are: ${declared.join(', ')}. Add "${field}" to the board's fields, or fix the spelling.`);
      }
      if (local.has(field)) {
        fail('badConfig', { invariant: name, field }, `Invariant "${name}" lists field "${field}" twice. A duplicate is almost always a second field name that was meant to be there, and the invariant would be checking only one of them. List each field once.`);
      }
      local.add(field);
      byField.get(field)?.push(invariant);
    }
  }

  return { all: invariants.slice(), byField, groupOf: buildGroups(declared, invariants) };
}

/**
 * Connected components over invariant spans, by union find.
 *
 * Transitive on purpose. If one invariant ties `status` to `amountDue` and
 * another ties `amountDue` to `currency`, then `currency` is part of the same
 * settlement story, and a claim rewriting `status` against a stale `currency`
 * is guessing. This is the conservative reading and it refuses some commits
 * that would have turned out fine. Splitting an invariant splits the group.
 */
function buildGroups(declared: readonly string[], invariants: readonly Invariant[]): Map<string, EntanglementGroup> {
  const parent = new Map<string, string>();
  for (const field of declared) parent.set(field, field);

  const find = (start: string): string => {
    let root = start;
    for (;;) {
      const next = parent.get(root);
      if (next === undefined || next === root) break;
      root = next;
    }
    let cursor = start;
    while (cursor !== root) {
      const next = parent.get(cursor) ?? root;
      parent.set(cursor, root);
      cursor = next;
    }
    return root;
  };

  for (const invariant of invariants) {
    const [first, ...rest] = invariant.fields;
    if (first === undefined) continue;
    for (const field of rest) {
      const a = find(first);
      const b = find(field);
      if (a !== b) parent.set(b, a);
    }
  }

  const members = new Map<string, string[]>();
  for (const field of declared) {
    const bucket = members.get(find(field));
    if (bucket === undefined) members.set(find(field), [field]);
    else bucket.push(field);
  }

  const namesByRoot = new Map<string, string[]>();
  for (const invariant of invariants) {
    const first = invariant.fields[0];
    if (first === undefined) continue;
    const bucket = namesByRoot.get(find(first));
    if (bucket === undefined) namesByRoot.set(find(first), [invariant.name]);
    else bucket.push(invariant.name);
  }

  const groupOf = new Map<string, EntanglementGroup>();
  for (const [root, fields] of members) {
    const group: EntanglementGroup = { fields: fields.slice().sort(), invariants: (namesByRoot.get(root) ?? []).slice() };
    for (const field of fields) groupOf.set(field, group);
  }
  return groupOf;
}

/** The union of the entanglement groups of every field in `fields`. */
export function entanglementClosure(graph: InvariantGraph, fields: Iterable<string>): string[] {
  const out = new Set<string>();
  for (const field of fields) {
    const group = graph.groupOf.get(field);
    if (group === undefined) out.add(field);
    else for (const member of group.fields) out.add(member);
  }
  return [...out].sort();
}

/** An invariant tying `field` directly to one of `written`, if there is one. */
export function linkingInvariant(graph: InvariantGraph, field: string, written: ReadonlySet<string>): Invariant | null {
  for (const invariant of graph.byField.get(field) ?? []) {
    for (const other of invariant.fields) if (other !== field && written.has(other)) return invariant;
  }
  return null;
}

/** Returns the violation explanation, or null when the invariant holds. */
export function evaluate(invariant: Invariant, state: ReadonlyMap<string, Value | undefined>): string | null {
  const allowed = new Set(invariant.fields);
  const target = Object.create(null) as Record<string, Value | undefined>;
  for (const field of invariant.fields) target[field] = state.get(field);

  const view = new Proxy(target, {
    get(_source, property): Value | undefined {
      // Symbols are how the runtime inspects an object (util.inspect, string
      // coercion, iteration protocols). Throwing on those would turn a debugger
      // hover into a crash, and they cannot be field names anyway.
      if (typeof property === 'symbol') return undefined;
      if (!allowed.has(property)) {
        fail('badConfig', { invariant: invariant.name, field: property }, `Invariant "${invariant.name}" read field "${property}", which is not in its declared fields (${invariant.fields.join(', ')}). Declared fields decide which commits re-check this invariant and which fields count as entangled, so a check that reads outside them stops being re-evaluated exactly when the hidden field changes. Add "${property}" to this invariant's fields.`);
      }
      return target[property];
    },
    has: (_source, property): boolean => typeof property === 'string' && allowed.has(property),
  }) as InvariantView;

  let verdict: true | string;
  try {
    verdict = invariant.check(view);
  } catch (error) {
    if (error instanceof BlackboardError) throw error;
    const reason = error instanceof Error ? error.message : String(error);
    fail('badConfig', { invariant: invariant.name, reason }, `Invariant "${invariant.name}" threw while checking a commit: ${reason}. A check has to be a total function of its declared fields, including the case where a field is still unset, because it runs on every commit that touches those fields. Guard for undefined inside the check rather than letting it throw.`);
  }

  if (verdict === true) return null;
  if (typeof verdict === 'string' && verdict.length > 0) return verdict;

  // `false` is refused rather than translated into a generic message. The
  // explanation is the only thing the refused agent has to work from, and a
  // boolean says a commit was rejected without saying which values caused it.
  return fail('badConfig', { invariant: invariant.name }, `Invariant "${invariant.name}" returned ${JSON.stringify(verdict)} instead of true or an explanation. A check returns true when the rule holds, or a sentence describing the violation when it does not, because that sentence is the entire message the refused agent receives. Return something like "status is refunded but amountDue is 249".`);
}
