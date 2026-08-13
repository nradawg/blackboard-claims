/**
 * The board, the claims, and the merge core.
 *
 * A claim is exclusive write ownership of a set of fields plus a point in time
 * read view of the whole board. Exclusivity settles who may write a field. It
 * does not settle whether the result is coherent, because an invariant can span
 * fields owned by two different claims, and that is the case this file is
 * really about.
 *
 * Every commit passes three gates, in order:
 *
 *   1. Ownership. A write to a field the claim does not own is refused, and so
 *      is a claim on a field another live claim already holds.
 *   2. Premise. Every field the session read, plus every field entangled with
 *      what it writes, still holds the value the session saw. This catches a
 *      write that was correct against the state its author read and is nonsense
 *      against the state it would land in.
 *   3. Invariants. Every invariant touching a written field is re-evaluated
 *      against the merged candidate, not against either agent's private view.
 *
 * All three run before anything is written, and the writes land as one step. A
 * partially applied commit would leave the board in a state no agent proposed,
 * which is the same failure as the merge it is meant to prevent.
 */

import { BlackboardError, deepEqual, describe, fail, normalizeForField, type Value } from './types.js';
import {
  compileInvariants,
  entanglementClosure,
  evaluate,
  linkingInvariant,
  type Invariant,
  type InvariantGraph,
} from './invariants.js';

export interface FieldInfo {
  readonly field: string;
  readonly present: boolean;
  readonly value: Value | undefined;
  /** Bumped on every applied write, including a write of the same value. */
  readonly version: number;
  readonly writer: string | null;
  readonly revision: number;
}

export interface ClaimInfo {
  readonly id: string;
  readonly agent: string;
  readonly fields: readonly string[];
}

/** `value` is meaningless when `present` is false. */
export interface PremiseEntry {
  readonly field: string;
  readonly present: boolean;
  readonly value: Value | null;
}

export interface WriteEntry {
  readonly field: string;
  readonly value: Value;
}

/**
 * The serializable form of a staged change. Premise and writes are arrays, not
 * objects, so ordering survives a JSON round trip and no field name can collide
 * with an object key that means something else.
 */
export interface Proposal {
  readonly agent: string;
  readonly claim: string | null;
  readonly basisRevision: number;
  readonly premise: readonly PremiseEntry[];
  readonly writes: readonly WriteEntry[];
}

export interface CommitResult {
  readonly agent: string;
  readonly revision: number;
  readonly applied: ReadonlyArray<{ readonly field: string; readonly value: Value; readonly version: number }>;
}

export interface BlackboardOptions {
  readonly fields: readonly string[];
  readonly invariants?: readonly Invariant[];
  readonly initial?: Readonly<Record<string, unknown>>;
}

/** @internal Exported only because the declaration emit needs a name for it. */
export interface FieldRecord {
  value: Value | undefined;
  present: boolean;
  version: number;
  writer: string | null;
  revision: number;
}

/** @internal Exported only because the declaration emit needs a name for it. */
export interface Core {
  fields: string[];
  fieldSet: Set<string>;
  graph: InvariantGraph;
  records: Map<string, FieldRecord>;
  claimByField: Map<string, string>;
  liveClaims: Map<string, { agent: string; fields: string[] }>;
  revision: number;
  nextId: number;
}

function requireAgent(agent: unknown): string {
  if (typeof agent !== 'string' || agent.length === 0) {
    fail('badConfig', {}, `An agent id is required and has to be a non empty string. Every refusal names the agent that caused it and every field records who last wrote it, so an anonymous writer makes the board's history unreadable. Pass a stable id such as "pricing" or "refund-worker-3".`);
  }
  return agent;
}

function requireField(core: Core, field: unknown): string {
  if (typeof field === 'string' && core.fieldSet.has(field)) return field;
  const shown = typeof field === 'string' ? field : String(field);
  return fail('unknownField', { field: shown }, `Field "${shown}" is not declared on this blackboard. Fields are declared up front because the entanglement graph, and therefore the set of values a write is checked against, is built from that declaration. Declared fields are: ${core.fields.join(', ')}. Add "${shown}" to the fields list, or fix the spelling.`);
}

function currentValue(core: Core, field: string): Value | undefined {
  const record = core.records.get(field);
  return record?.present === true ? record.value : undefined;
}

function candidateState(core: Core, writes: ReadonlyMap<string, Value>): Map<string, Value | undefined> {
  const state = new Map<string, Value | undefined>();
  for (const field of core.fields) state.set(field, currentValue(core, field));
  for (const [field, value] of writes) state.set(field, value);
  return state;
}

/** Why a field is in the premise. Quoted verbatim in the refusal message. */
function premiseReason(core: Core, field: string, written: ReadonlySet<string>): string {
  if (written.has(field)) {
    return `This commit writes "${field}", so the value it replaces has to be the value the claim read.`;
  }
  const link = linkingInvariant(core.graph, field, written);
  if (link !== null) {
    const others = link.fields.filter((name) => name !== field && written.has(name));
    return `"${field}" is constrained together with ${others.join(', ')} by invariant "${link.name}", so a value written for ${others.join(', ')} is only meaningful against the "${field}" the claim read.`;
  }
  const group = core.graph.groupOf.get(field);
  if (group !== undefined && group.invariants.length > 0) {
    return `"${field}" is in the same entanglement group as the fields this commit writes (group: ${group.fields.join(', ')}; invariants: ${group.invariants.join(', ')}), so its value is part of the premise even though this commit does not write it.`;
  }
  return `This claim read "${field}", so its value is part of the premise the commit was computed from.`;
}

function releaseClaim(core: Core, id: string): void {
  const claim = core.liveClaims.get(id);
  if (claim === undefined) return;
  for (const field of claim.fields) core.claimByField.delete(field);
  core.liveClaims.delete(id);
}

function applyProposal(core: Core, raw: unknown): CommitResult {
  const proposal = parseProposal(core, raw);
  const agent = proposal.agent;

  const writes = new Map<string, Value>();
  for (const entry of proposal.writes) {
    if (writes.has(entry.field)) {
      fail('invalidProposal', { agent, field: entry.field }, `Agent "${agent}" cannot apply this proposal: it writes "${entry.field}" twice. Two values for one field in one commit is ambiguous, and picking either would be the same last write wins guess this module refuses to make. Decide on one value before sealing the proposal.`);
    }
    writes.set(entry.field, entry.value);
  }

  // Gate 1: ownership.
  const claim = proposal.claim === null ? null : core.liveClaims.get(proposal.claim);
  if (proposal.claim !== null && claim === undefined) {
    fail('claimClosed', { agent, claim: proposal.claim }, `Agent "${agent}" cannot apply the proposal sealed under claim ${proposal.claim}: that claim is no longer live. A claim is released by a successful commit or by release(), and a proposal that outlives its claim was computed against a board that may have moved on since. Open a new claim, read the board again, and recompute the write.`);
  }
  if (claim !== null && claim !== undefined && claim.agent !== agent) {
    fail('claimConflict', { agent, claim: proposal.claim ?? undefined, holder: claim.agent }, `Agent "${agent}" cannot apply a proposal sealed under claim ${proposal.claim}, which is held by agent "${claim.agent}". A claim records which agent read the state a write was derived from, so applying another agent's claim would attribute the write to a read that never happened. Open a claim as "${agent}".`);
  }
  for (const field of writes.keys()) {
    const holder = core.claimByField.get(field);
    if (holder !== undefined && holder !== proposal.claim) {
      const owner = core.liveClaims.get(holder);
      fail('claimConflict', { agent, field, claim: proposal.claim ?? undefined, holder }, `Agent "${agent}" cannot write "${field}": claim ${holder}, held by agent "${owner?.agent ?? 'unknown'}", currently owns that field. Two writers on one field with neither able to see the other is the race a claim exists to remove. Wait for ${holder} to commit or release, then read the value it leaves behind and recompute.`);
    }
    if (claim !== null && claim !== undefined && !claim.fields.includes(field)) {
      fail('notClaimed', { agent, field, claim: proposal.claim ?? undefined, fields: claim.fields }, `Agent "${agent}" cannot write "${field}" under claim ${proposal.claim}: that claim owns ${claim.fields.join(', ')} and nothing else. Writing outside the claim would let another agent change the field between the read and the write without either one noticing. Open a claim that covers "${field}" as well.`);
    }
  }

  // Gate 2: premise. The closure requirement is enforced here, not only in
  // seal(), so a hand built proposal cannot skip the entanglement check by
  // simply not mentioning the fields it would rather not think about.
  const written = new Set(writes.keys());
  const premise = new Map<string, Value | undefined>();
  for (const entry of proposal.premise) premise.set(entry.field, entry.present ? entry.value : undefined);

  for (const field of entanglementClosure(core.graph, written)) {
    if (premise.has(field)) continue;
    const link = linkingInvariant(core.graph, field, written);
    const because = link !== null
      ? `Those fields are constrained together by invariant "${link.name}"`
      : `That field is in the same entanglement group as the fields being written`;
    fail('invalidProposal', { agent, field }, `Agent "${agent}" cannot apply this proposal: it writes ${[...written].join(', ')} without recording what it saw for "${field}". ${because}, so a write to one of them is only meaningful relative to the value of the other, and a proposal that omits it cannot be checked at all. Record "${field}" in the premise, or build the proposal from a session so the entanglement is filled in for you.`);
  }

  for (const [field, seen] of premise) {
    const now = currentValue(core, field);
    // Compared by value, not by version. A field that changed and changed back
    // still holds the value the write was derived from, and gate 3 re-checks
    // the merged result anyway, so refusing on a version counter alone would
    // reject commits whose premise is perfectly intact.
    if (deepEqual(seen, now)) continue;
    const record = core.records.get(field);
    const writer = record?.writer;
    const attribution = writer === null || writer === undefined
      ? `at revision ${record?.revision ?? 0}`
      : `by agent "${writer}" at revision ${record?.revision ?? 0}`;
    fail('stalePremise', { agent, field, seen, current: now }, `Agent "${agent}" cannot commit: field "${field}" changed after this claim read it. The claim saw ${describe(seen)} and the board now holds ${describe(now)}, written ${attribution}. ${premiseReason(core, field, written)} Committing anyway would record a combination of values that no agent ever computed and none of them would have accepted. Release this claim, read the board again, recompute, and commit from a fresh claim.`);
  }

  // Gate 3: invariants over the merged candidate.
  const candidate = candidateState(core, writes);
  const checked = new Set<string>();
  for (const field of written) {
    for (const invariant of core.graph.byField.get(field) ?? []) {
      if (checked.has(invariant.name)) continue;
      checked.add(invariant.name);
      const violation = evaluate(invariant, candidate);
      if (violation === null) continue;
      const owned = claim?.fields ?? [...written];
      const missing = invariant.fields.filter((name) => !owned.includes(name));
      const advice = missing.length === 0
        ? `Change the staged values so the rule holds, or leave the board as it is.`
        : `Repairing this needs ${invariant.fields.join(' and ')} to move together, and this claim does not own ${missing.join(', ')}. Open one claim covering ${invariant.fields.join(', ')} and write them in the same commit.`;
      fail('invariantViolated', { agent, invariant: invariant.name, reason: violation, fields: invariant.fields }, `Agent "${agent}" cannot commit: the result would violate invariant "${invariant.name}". The invariant reports: ${violation}. ${advice}`);
    }
  }

  // Apply. Nothing above this line has touched the board.
  core.revision += 1;
  const applied: Array<{ field: string; value: Value; version: number }> = [];
  for (const [field, value] of writes) {
    const version = (core.records.get(field)?.version ?? 0) + 1;
    core.records.set(field, { value, present: true, version, writer: agent, revision: core.revision });
    applied.push({ field, value, version });
  }
  if (proposal.claim !== null) releaseClaim(core, proposal.claim);
  return { agent, revision: core.revision, applied };
}

function parseProposal(core: Core, raw: unknown): Proposal {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    fail('invalidProposal', {}, `A proposal has to be an object with agent, claim, basisRevision, premise, and writes. What arrived was ${raw === null ? 'null' : typeof raw}. Build proposals with session.seal() where you can, since the premise it fills in is what makes the commit checkable at all.`);
  }
  const source = raw as Record<string, unknown>;
  const agent = requireAgent(source['agent']);

  const claim = source['claim'];
  if (claim !== null && typeof claim !== 'string') {
    fail('invalidProposal', { agent }, `Agent "${agent}" sent a proposal whose claim is ${typeof claim}. It has to be the id of a live claim, or null for a proposal made without one. Anything else leaves it undecided whether the fields being written were reserved, and that is exactly the question the field has to answer.`);
  }

  const writesRaw = source['writes'];
  if (!Array.isArray(writesRaw) || writesRaw.length === 0) {
    fail('emptyCommit', { agent }, `Agent "${agent}" sent a proposal with no writes. An empty commit is ambiguous: it could mean the agent decided to change nothing, or that a set() call was lost on the way. If the agent decided to change nothing, release the claim instead of committing.`);
  }

  const writes: WriteEntry[] = [];
  for (const entry of writesRaw) {
    if (typeof entry !== 'object' || entry === null) {
      fail('invalidProposal', { agent }, `Agent "${agent}" sent a proposal containing a write that is not an object. Each write is { field, value }. Rebuild the proposal with session.seal().`);
    }
    const record = entry as Record<string, unknown>;
    const field = requireField(core, record['field']);
    writes.push({ field, value: normalizeForField(field, record['value']) });
  }

  const premiseRaw = source['premise'];
  if (!Array.isArray(premiseRaw)) {
    fail('invalidProposal', { agent }, `Agent "${agent}" sent a proposal with no premise array. The premise lists the values the write was derived from, and without it there is nothing to compare against the board, so the commit could only be accepted on trust. Seal the proposal from a session, which records the premise for you.`);
  }

  const premise: PremiseEntry[] = [];
  const seen = new Set<string>();
  for (const entry of premiseRaw) {
    if (typeof entry !== 'object' || entry === null) {
      fail('invalidProposal', { agent }, `Agent "${agent}" sent a proposal containing a premise entry that is not an object. Each entry is { field, present, value }, where present distinguishes a field that held nothing from a field that held null.`);
    }
    const record = entry as Record<string, unknown>;
    const field = requireField(core, record['field']);
    if (seen.has(field)) {
      fail('invalidProposal', { agent, field }, `Agent "${agent}" sent a proposal whose premise mentions "${field}" twice. The field held one value when the claim read it, so two entries means two different beliefs about the same read, and there is no way to tell which one the write was derived from. Record each field once.`);
    }
    seen.add(field);
    const present = record['present'];
    if (typeof present !== 'boolean') {
      fail('invalidProposal', { agent, field }, `Agent "${agent}" sent a premise entry for "${field}" without a boolean present flag. A field that was never written and a field written to null are different states, and only that flag tells them apart. Set present to true or false explicitly.`);
    }
    premise.push({ field, present, value: present ? normalizeForField(field, record['value']) : null });
  }

  const basis = source['basisRevision'];
  return {
    agent,
    claim: claim ?? null,
    basisRevision: typeof basis === 'number' && Number.isFinite(basis) ? basis : 0,
    premise,
    writes,
  };
}

/**
 * One read, decide, and write cycle by one agent.
 *
 * `read()` returns the value as of the moment the session was created, not the
 * live value. Reads inside a session have to be repeatable, because the premise
 * recorded at commit time is a claim about what the agent saw, and a read that
 * drifted mid decision would make that claim false. Use `Blackboard.read` for a
 * deliberately live look that does not join the premise.
 */
export class Session {
  readonly id: string;
  readonly agent: string;
  /** The fields this session owns exclusively, or null for a session with no claim. */
  readonly claimed: readonly string[] | null;
  readonly basisRevision: number;

  private readonly core: Core;
  private readonly snapshot: Map<string, Value | undefined>;
  private readonly reads = new Set<string>();
  private readonly writes = new Map<string, Value>();
  private state: 'open' | 'sealed' | 'closed' = 'open';

  /** @internal Constructed by Blackboard.open and Blackboard.draft. */
  constructor(core: Core, id: string, agent: string, claimed: string[] | null) {
    this.core = core;
    this.id = id;
    this.agent = agent;
    this.claimed = claimed === null ? null : Object.freeze(claimed.slice());
    this.basisRevision = core.revision;
    this.snapshot = new Map<string, Value | undefined>();
    for (const field of core.fields) this.snapshot.set(field, currentValue(core, field));
  }

  private assertUsable(verb: string): void {
    if (this.state === 'open') return;
    const detail = this.state === 'sealed'
      ? `it was already sealed into a proposal, which is now the only thing that can be applied`
      : `it already committed or was released`;
    fail('claimClosed', { agent: this.agent, claim: this.id }, `Agent "${this.agent}" cannot ${verb} on claim ${this.id}: ${detail}. A claim describes one read, decide, and write cycle, and reusing it would mix a fresh decision with a stale read view. Open a new claim.`);
  }

  /** The value as of session creation. Records the field in the premise. */
  read(field: string): Value | undefined {
    this.reads.add(requireField(this.core, field));
    return this.snapshot.get(field);
  }

  set(field: string, value: unknown): this {
    this.assertUsable('stage a write');
    const name = requireField(this.core, field);
    if (this.claimed !== null && !this.claimed.includes(name)) {
      fail('notClaimed', { agent: this.agent, field: name, claim: this.id, fields: this.claimed }, `Agent "${this.agent}" cannot stage a write to "${name}" on claim ${this.id}: this claim owns ${this.claimed.join(', ')} and nothing else. A write outside the claim is a write nobody reserved, so another agent could change the field between this decision and this commit with neither one noticing. Open a claim that covers "${name}".`);
    }
    this.writes.set(name, normalizeForField(name, value));
    return this;
  }

  /** The fields that will be compared against the board at commit time. */
  premiseFields(): string[] {
    const fields = new Set(this.reads);
    for (const field of entanglementClosure(this.core.graph, this.writes.keys())) fields.add(field);
    return [...fields].sort();
  }

  staged(): ReadonlyMap<string, Value> {
    return new Map(this.writes);
  }

  /** Freezes this session into a serializable proposal. The claim stays held. */
  seal(): Proposal {
    this.assertUsable('seal a proposal');
    if (this.writes.size === 0) {
      fail('emptyCommit', { agent: this.agent, claim: this.id }, `Agent "${this.agent}" sealed claim ${this.id} with no staged writes. A proposal that changes nothing is ambiguous: it could mean the agent decided not to act, or that a set() call was missed. Call release() if the agent decided not to act.`);
    }
    const premise: PremiseEntry[] = this.premiseFields().map((field) => {
      const seen = this.snapshot.get(field);
      return { field, present: seen !== undefined, value: seen ?? null };
    });
    this.state = 'sealed';
    return {
      agent: this.agent,
      claim: this.claimed === null ? null : this.id,
      basisRevision: this.basisRevision,
      premise,
      writes: [...this.writes].map(([field, value]) => ({ field, value })),
    };
  }

  /**
   * Applies the staged writes. Throws on any refusal, and a refused commit
   * leaves the claim held so the agent can inspect the board before releasing.
   */
  commit(): CommitResult {
    this.assertUsable('commit');
    const proposal = this.seal();
    try {
      const result = applyProposal(this.core, proposal);
      this.state = 'closed';
      return result;
    } catch (error) {
      this.state = 'open';
      throw error;
    }
  }

  /** Drops the claim without writing. Safe to call more than once. */
  release(): void {
    if (this.claimed !== null) releaseClaim(this.core, this.id);
    this.state = 'closed';
  }
}

export class Blackboard {
  private readonly core: Core;

  constructor(options: BlackboardOptions) {
    const declared = options?.fields;
    if (!Array.isArray(declared) || declared.length === 0) {
      fail('badConfig', {}, `A blackboard needs at least one declared field. Fields are fixed at construction because the entanglement graph is derived from them, and a board that grew fields at run time could not tell whether an existing invariant already covered a new one. List every field the agents will share.`);
    }
    const fieldSet = new Set<string>();
    for (const field of declared) {
      if (typeof field !== 'string' || field.length === 0) {
        fail('badConfig', {}, `A field name has to be a non empty string. Field names appear in every refusal message and in every proposal that crosses a process boundary, so an empty or non string name makes both unreadable.`);
      }
      if (field === '__proto__') {
        fail('badConfig', { field }, `"__proto__" cannot be used as a field name. Snapshots and initial state are plain objects, and a key named __proto__ sets the prototype there instead of a property, so the field would read back as something other than what was written. Rename it, for example to "protoRef".`);
      }
      if (fieldSet.has(field)) {
        fail('badConfig', { field }, `Field "${field}" is declared twice. A duplicate usually means a second field name was intended, and leaving it would silently merge two pieces of state into one. Declare each field once.`);
      }
      fieldSet.add(field);
    }

    const fields = declared.slice();
    this.core = {
      fields,
      fieldSet,
      graph: compileInvariants(fields, options.invariants ?? []),
      records: new Map<string, FieldRecord>(),
      claimByField: new Map<string, string>(),
      liveClaims: new Map<string, { agent: string; fields: string[] }>(),
      revision: 0,
      nextId: 0,
    };

    for (const field of fields) {
      this.core.records.set(field, { value: undefined, present: false, version: 0, writer: null, revision: 0 });
    }
    for (const [field, value] of Object.entries(options.initial ?? {})) {
      requireField(this.core, field);
      this.core.records.set(field, { value: normalizeForField(field, value), present: true, version: 1, writer: null, revision: 0 });
    }

    // A board that starts out violating its own invariants would refuse the
    // first commit that touched the broken fields and blame the agent for a
    // state it inherited, so the violation is reported here instead.
    const violation = this.findViolation();
    if (violation !== null) {
      fail('badConfig', { invariant: violation.invariant, reason: violation.reason }, `This blackboard cannot be constructed: its initial values already violate invariant "${violation.invariant}". The invariant reports: ${violation.reason}. Every commit is checked on the assumption that the board was consistent before it, so starting inconsistent would make the first agent to touch these fields look responsible. Fix the initial values, or leave the fields unset and let an agent write them.`);
    }
  }

  /** Declared fields, in declaration order. */
  fields(): readonly string[] {
    return Object.freeze(this.core.fields.slice());
  }

  /** The live value. Not recorded as a premise, unlike `Session.read`. */
  read(field: string): Value | undefined {
    return currentValue(this.core, requireField(this.core, field));
  }

  inspect(field: string): FieldInfo {
    const name = requireField(this.core, field);
    const record = this.core.records.get(name);
    return {
      field: name,
      present: record?.present ?? false,
      value: record?.present === true ? record.value : undefined,
      version: record?.version ?? 0,
      writer: record?.writer ?? null,
      revision: record?.revision ?? 0,
    };
  }

  get revision(): number {
    return this.core.revision;
  }

  snapshot(): { revision: number; values: Record<string, Value> } {
    const values: Record<string, Value> = {};
    for (const field of this.core.fields) {
      const value = currentValue(this.core, field);
      if (value !== undefined) values[field] = value;
    }
    return { revision: this.core.revision, values };
  }

  /** Every field jointly constrained with `field`, including `field` itself. */
  entanglementOf(field: string): readonly string[] {
    return Object.freeze(entanglementClosure(this.core.graph, [requireField(this.core, field)]));
  }

  claims(): readonly ClaimInfo[] {
    return [...this.core.liveClaims].map(([id, claim]) => ({ id, agent: claim.agent, fields: Object.freeze(claim.fields.slice()) }));
  }

  /** Takes exclusive ownership of `write` plus a read view of the whole board. */
  open(agent: string, options: { readonly write: readonly string[] }): Session {
    const owner = requireAgent(agent);
    const requested = options?.write;
    if (!Array.isArray(requested) || requested.length === 0) {
      fail('badConfig', { agent: owner }, `Agent "${owner}" opened a claim with no fields. A claim with nothing in it reserves nothing and can commit nothing, so it is almost always a missing argument. List the fields this agent intends to write, or call draft() if it will decide which fields to write later.`);
    }
    const fields: string[] = [];
    for (const raw of requested) {
      const field = requireField(this.core, raw);
      if (fields.includes(field)) {
        fail('badConfig', { agent: owner, field }, `Agent "${owner}" listed "${field}" twice when opening a claim. A duplicate usually means a second field name was intended, and the claim would silently be narrower than the agent thinks. List each field once.`);
      }
      const holder = this.core.claimByField.get(field);
      if (holder !== undefined) {
        const existing = this.core.liveClaims.get(holder);
        fail('claimConflict', { agent: owner, field, holder }, `Agent "${owner}" cannot claim "${field}": claim ${holder}, held by agent "${existing?.agent ?? 'unknown'}", already owns it. Two live claims on one field is exactly the race this module exists to remove, since both would read the same value and one would overwrite work it never saw. Wait for ${holder} to commit or release, then open again and read the value it left.`);
      }
      fields.push(field);
    }

    this.core.nextId += 1;
    const id = `claim-${this.core.nextId}`;
    for (const field of fields) this.core.claimByField.set(field, id);
    this.core.liveClaims.set(id, { agent: owner, fields: fields.slice() });
    return new Session(this.core, id, owner, fields);
  }

  /**
   * A session with a read view but no reservation, for an agent that works
   * offline and proposes later, or for a field nobody contends. The premise
   * check still applies, so a losing draft is refused rather than silently
   * overwriting the winner.
   */
  draft(agent: string): Session {
    const owner = requireAgent(agent);
    this.core.nextId += 1;
    return new Session(this.core, `draft-${this.core.nextId}`, owner, null);
  }

  /** Applies a proposal, including one built in another process. */
  apply(proposal: unknown): CommitResult {
    return applyProposal(this.core, proposal);
  }

  /** Throws if any invariant is currently violated. Should never fire. */
  verify(): void {
    const violation = this.findViolation();
    if (violation === null) return;
    throw new BlackboardError(
      `The blackboard violates invariant "${violation.invariant}". The invariant reports: ${violation.reason}. Every commit is checked before it lands, so a violated invariant here means state reached the board through some path other than commit. Treat it as a bug in this module, or in whatever mutated the board directly.`,
      'invariantViolated',
      { invariant: violation.invariant, reason: violation.reason },
    );
  }

  private findViolation(): { invariant: string; reason: string } | null {
    const state = candidateState(this.core, new Map<string, Value>());
    for (const invariant of this.core.graph.all) {
      const reason = evaluate(invariant, state);
      if (reason !== null) return { invariant: invariant.name, reason };
    }
    return null;
  }
}
