import { describe, expect, it } from 'vitest';
import {
  Blackboard,
  BlackboardError,
  type BlackboardOptions,
  type Invariant,
  type InvariantView,
  type Value,
} from '../src/index.js';

const amountNotNegative: Invariant = {
  name: 'amount-is-not-negative',
  fields: ['amountDue'],
  check: (view) => {
    const due = view['amountDue'];
    return typeof due === 'number' && due < 0 ? `amountDue is ${due}, which is below zero` : true;
  },
};

const refundedOwesNothing: Invariant = {
  name: 'refunded-order-owes-nothing',
  fields: ['status', 'amountDue'],
  check: (view) => {
    if (view['status'] !== 'refunded') return true;
    const due = view['amountDue'];
    return due === undefined || due === 0 ? true : `status is "refunded" but amountDue is ${JSON.stringify(due)}`;
  },
};

function board(overrides: Partial<BlackboardOptions> = {}): Blackboard {
  return new Blackboard({
    fields: ['status', 'amountDue', 'note', 'meta'],
    invariants: [refundedOwesNothing],
    initial: { status: 'paid', amountDue: 0 },
    ...overrides,
  });
}

function refusal(run: () => unknown): BlackboardError {
  try {
    run();
  } catch (error) {
    if (error instanceof BlackboardError) return error;
    throw error;
  }
  throw new Error('expected the call to be refused, but it returned normally');
}

describe('declaration', () => {
  it('refuses a board with no fields', () => {
    expect(refusal(() => new Blackboard({ fields: [] })).code).toBe('badConfig');
  });

  it('refuses a duplicate field name', () => {
    const error = refusal(() => new Blackboard({ fields: ['a', 'b', 'a'] }));
    expect(error.code).toBe('badConfig');
    expect(error.detail.field).toBe('a');
  });

  it('refuses an empty field name', () => {
    expect(refusal(() => new Blackboard({ fields: ['a', ''] })).code).toBe('badConfig');
  });

  it('refuses __proto__ as a field name', () => {
    expect(refusal(() => new Blackboard({ fields: ['__proto__'] })).message).toContain('sets the prototype');
  });

  it('refuses an invariant over a field that does not exist', () => {
    const error = refusal(() =>
      new Blackboard({
        fields: ['a'],
        invariants: [{ name: 'ghost', fields: ['b'], check: () => true }],
      }),
    );
    expect(error.detail.field).toBe('b');
    expect(error.message).toContain('reads undefined forever');
  });

  it('refuses two invariants with the same name', () => {
    const rule: Invariant = { name: 'same', fields: ['a'], check: () => true };
    expect(refusal(() => new Blackboard({ fields: ['a'], invariants: [rule, { ...rule }] })).code).toBe('badConfig');
  });

  it('refuses an invariant that declares no fields', () => {
    expect(
      refusal(() => new Blackboard({ fields: ['a'], invariants: [{ name: 'empty', fields: [], check: () => true }] }))
        .message,
    ).toContain('never checked');
  });

  it('refuses an invariant with no check function', () => {
    const broken = { name: 'noop', fields: ['a'] } as unknown as Invariant;
    expect(refusal(() => new Blackboard({ fields: ['a'], invariants: [broken] })).code).toBe('badConfig');
  });

  it('refuses an invariant that lists a field twice', () => {
    const rule: Invariant = { name: 'dupe', fields: ['a', 'a'], check: () => true };
    expect(refusal(() => new Blackboard({ fields: ['a'], invariants: [rule] })).code).toBe('badConfig');
  });

  it('refuses initial values that already violate an invariant', () => {
    const error = refusal(() => board({ initial: { status: 'refunded', amountDue: 249 } }));
    expect(error.code).toBe('badConfig');
    expect(error.detail.invariant).toBe('refunded-order-owes-nothing');
  });

  it('refuses an initial value for an undeclared field', () => {
    expect(refusal(() => board({ initial: { nope: 1 } })).code).toBe('unknownField');
  });

  it('reports declared fields in declaration order', () => {
    expect(board().fields()).toEqual(['status', 'amountDue', 'note', 'meta']);
  });
});

describe('values', () => {
  const stage = (value: unknown): BlackboardError =>
    refusal(() => board().open('a', { write: ['meta'] }).set('meta', value));

  it('refuses undefined', () => {
    expect(stage(undefined).message).toContain('never written');
  });

  it('refuses NaN', () => {
    expect(stage(Number.NaN).message).toContain('NaN never satisfies against itself');
  });

  it('refuses Infinity', () => {
    expect(stage(Number.POSITIVE_INFINITY).code).toBe('invalidValue');
  });

  it('refuses a function', () => {
    expect(stage(() => 1).code).toBe('invalidValue');
  });

  it('refuses a Date, naming the type', () => {
    expect(stage(new Date(0)).message).toContain('is a Date');
  });

  it('refuses a cyclic object', () => {
    const cyclic: Record<string, unknown> = {};
    cyclic['self'] = cyclic;
    expect(stage(cyclic).message).toContain('contains a cycle');
  });

  it('refuses a nested bad value, naming the path', () => {
    expect(stage({ tier: { rate: Number.NaN } }).message).toContain('meta.tier.rate');
  });

  it('stores nested plain objects and arrays', () => {
    const live = board();
    live.open('a', { write: ['meta'] }).set('meta', { tags: ['x', 'y'], tier: { rate: 2 } }).commit();
    expect(live.read('meta')).toEqual({ tags: ['x', 'y'], tier: { rate: 2 } });
  });

  it('copies the value, so later mutation of the source does not reach the board', () => {
    const live = board();
    const source = { tags: ['x'] };
    live.open('a', { write: ['meta'] }).set('meta', source).commit();
    source.tags.push('y');
    expect(live.read('meta')).toEqual({ tags: ['x'] });
  });

  it('hands back a frozen value', () => {
    const live = board();
    live.open('a', { write: ['meta'] }).set('meta', { tags: ['x'] }).commit();
    expect(Object.isFrozen(live.read('meta'))).toBe(true);
  });

  it('keeps a __proto__ key inside a value as an ordinary property', () => {
    const live = board();
    const parsed: unknown = JSON.parse('{"__proto__": {"admin": true}, "ok": 1}');
    live.open('a', { write: ['meta'] }).set('meta', parsed).commit();
    const stored = live.read('meta') as Record<string, Value>;
    expect(Object.keys(stored).sort()).toEqual(['__proto__', 'ok']);
    expect(Object.getPrototypeOf(stored)).toBe(Object.prototype);
  });

  it('keeps null distinct from unset', () => {
    const live = board();
    expect(live.inspect('note').present).toBe(false);
    live.open('a', { write: ['note'] }).set('note', null).commit();
    expect(live.inspect('note')).toMatchObject({ present: true, value: null });
  });
});

describe('claims', () => {
  it('refuses a second claim on a field already owned', () => {
    const live = board();
    live.open('refund', { write: ['status'] });
    const error = refusal(() => live.open('pricing', { write: ['status', 'note'] }));
    expect(error.code).toBe('claimConflict');
    expect(error.detail.holder).toBe('claim-1');
  });

  it('lets claims on different fields coexist', () => {
    const live = board();
    live.open('a', { write: ['status'] });
    live.open('b', { write: ['note'] });
    expect(live.claims().map((claim) => claim.agent)).toEqual(['a', 'b']);
  });

  it('refuses a write to a field the claim does not own', () => {
    const live = board();
    const claim = live.open('a', { write: ['note'] });
    const error = refusal(() => claim.set('status', 'refunded'));
    expect(error.code).toBe('notClaimed');
    expect(error.message).toContain('this claim owns note and nothing else');
  });

  it('releases the claim on a successful commit', () => {
    const live = board();
    live.open('a', { write: ['note'] }).set('note', 'hi').commit();
    expect(live.claims()).toHaveLength(0);
    expect(live.open('b', { write: ['note'] }).read('note')).toBe('hi');
  });

  it('frees the field on release', () => {
    const live = board();
    const claim = live.open('a', { write: ['note'] });
    claim.release();
    expect(() => live.open('b', { write: ['note'] })).not.toThrow();
  });

  it('tolerates release being called twice', () => {
    const live = board();
    const claim = live.open('a', { write: ['note'] });
    claim.release();
    expect(() => claim.release()).not.toThrow();
  });

  it('refuses to reuse a committed claim', () => {
    const live = board();
    const claim = live.open('a', { write: ['note'] });
    claim.set('note', 'hi').commit();
    expect(refusal(() => claim.set('note', 'again')).code).toBe('claimClosed');
  });

  it('refuses a commit with nothing staged', () => {
    const live = board();
    const error = refusal(() => live.open('a', { write: ['note'] }).commit());
    expect(error.code).toBe('emptyCommit');
    expect(error.message).toContain('release()');
  });

  it('refuses a claim with no fields', () => {
    expect(refusal(() => board().open('a', { write: [] })).code).toBe('badConfig');
  });

  it('refuses a claim listing the same field twice', () => {
    expect(refusal(() => board().open('a', { write: ['note', 'note'] })).code).toBe('badConfig');
  });

  it('refuses a claim on an undeclared field', () => {
    expect(refusal(() => board().open('a', { write: ['ghost'] })).code).toBe('unknownField');
  });

  it('refuses an anonymous agent', () => {
    expect(refusal(() => board().open('', { write: ['note'] })).code).toBe('badConfig');
  });
});

describe('premise', () => {
  it('serves repeatable reads from the moment the session opened', () => {
    const live = board();
    const claim = live.open('a', { write: ['note'] });
    live.open('b', { write: ['status'] }).set('status', 'settled').commit();
    expect(claim.read('status')).toBe('paid');
    expect(live.read('status')).toBe('settled');
  });

  it('does not put a board level read into the premise', () => {
    const live = board();
    const scribe = live.draft('scribe');
    expect(live.read('status')).toBe('paid');
    scribe.set('note', 'hi');
    live.draft('other').set('status', 'settled').commit();
    expect(scribe.commit().revision).toBe(2);
  });

  it('does put a session read of an unrelated field into the premise', () => {
    const live = board();
    const scribe = live.draft('scribe');
    scribe.read('status');
    scribe.set('note', 'hi');
    live.draft('other').set('status', 'settled').commit();
    expect(refusal(() => scribe.commit()).detail.field).toBe('status');
  });

  it('reports the fields it will check', () => {
    const live = board();
    const claim = live.open('a', { write: ['amountDue'] });
    claim.read('note');
    claim.set('amountDue', 5);
    expect(claim.premiseFields()).toEqual(['amountDue', 'note', 'status']);
  });

  it('accepts a value that changed and changed back', () => {
    const live = board();
    const pricing = live.draft('pricing');
    live.draft('a').set('status', 'settled').commit();
    live.draft('b').set('status', 'paid').commit();
    pricing.set('amountDue', 5);
    // The premise is the value the write was derived from, not a version
    // counter, and "paid" is still what the pricing agent reasoned about.
    expect(pricing.commit().revision).toBe(3);
  });

  it('accepts a concurrent write of an identical value', () => {
    const live = board();
    const pricing = live.draft('pricing');
    live.draft('a').set('status', 'paid').commit();
    pricing.set('amountDue', 5);
    expect(() => pricing.commit()).not.toThrow();
    expect(live.inspect('status').version).toBe(2);
  });

  it('is a compare and set even on a field with no invariants', () => {
    const live = board();
    const first = live.draft('a');
    const second = live.draft('b');
    first.set('note', 'from a');
    second.set('note', 'from b');
    second.commit();
    const error = refusal(() => first.commit());
    expect(error.code).toBe('stalePremise');
    expect(error.detail.field).toBe('note');
    expect(live.read('note')).toBe('from b');
  });

  it('reports an unset field as unset in the refusal', () => {
    const live = board();
    const scribe = live.draft('scribe');
    scribe.set('note', 'first');
    live.draft('other').set('note', 'second').commit();
    expect(refusal(() => scribe.commit()).message).toContain('The claim saw unset');
  });
});

describe('invariants', () => {
  it('refuses a check that reads a field it did not declare', () => {
    const nosy: Invariant = {
      name: 'nosy',
      fields: ['status'],
      check: (view: InvariantView) => (view['amountDue'] === 0 ? true : 'no'),
    };
    const error = refusal(() => board({ invariants: [nosy] }));
    expect(error.code).toBe('badConfig');
    expect(error.detail.field).toBe('amountDue');
    expect(error.message).toContain('stops being re-evaluated');
  });

  it('catches an undeclared read that only happens on some values', () => {
    const lazy: Invariant = {
      name: 'lazy',
      fields: ['status'],
      check: (view: InvariantView) => (view['status'] === 'refunded' ? String(view['amountDue']) : true),
    };
    const live = board({ invariants: [lazy] });
    const error = refusal(() => live.open('a', { write: ['status'] }).set('status', 'refunded').commit());
    expect(error.detail.field).toBe('amountDue');
  });

  it('refuses a check that returns false instead of an explanation', () => {
    const terse = {
      name: 'terse',
      fields: ['status'],
      check: (view: InvariantView) => view['status'] !== 'refunded',
    } as unknown as Invariant;
    const live = board({ invariants: [terse] });
    const error = refusal(() => live.open('a', { write: ['status'] }).set('status', 'refunded').commit());
    expect(error.code).toBe('badConfig');
    expect(error.message).toContain('instead of true or an explanation');
  });

  it('refuses a check that returns an empty string', () => {
    const blank = { name: 'blank', fields: ['status'], check: () => '' } as unknown as Invariant;
    expect(refusal(() => board({ invariants: [blank] })).code).toBe('badConfig');
  });

  it('surfaces a check that throws, naming the invariant', () => {
    const angry: Invariant = {
      name: 'angry',
      fields: ['status'],
      check: () => {
        throw new TypeError('cannot read length of undefined');
      },
    };
    const error = refusal(() => board({ invariants: [angry] }));
    expect(error.detail.invariant).toBe('angry');
    expect(error.message).toContain('cannot read length of undefined');
  });

  it('shows an unset field to the check as undefined', () => {
    let saw: Value | undefined = 'not called';
    const watcher: Invariant = {
      name: 'watcher',
      fields: ['note'],
      check: (view) => {
        saw = view['note'];
        return true;
      },
    };
    board({ invariants: [watcher] });
    expect(saw).toBeUndefined();
  });

  it('enforces a single field invariant as plain validation', () => {
    const live = board({ invariants: [amountNotNegative] });
    const error = refusal(() => live.open('a', { write: ['amountDue'] }).set('amountDue', -5).commit());
    expect(error.detail.invariant).toBe('amount-is-not-negative');
    expect(error.message).toContain('Change the staged values');
  });

  it('does not entangle fields that share no invariant', () => {
    const live = board({ invariants: [amountNotNegative] });
    expect(live.entanglementOf('amountDue')).toEqual(['amountDue']);
    expect(live.entanglementOf('status')).toEqual(['status']);
  });

  it('leaves a commit alone when it touches no invariant field', () => {
    const live = board();
    expect(live.open('a', { write: ['note'] }).set('note', 'hi').commit().revision).toBe(1);
    live.verify();
  });

  it('passes verify on a healthy board', () => {
    expect(() => board().verify()).not.toThrow();
  });
});

describe('proposals', () => {
  it('survives a JSON round trip and applies', () => {
    const live = board();
    const claim = live.open('scribe', { write: ['note'] });
    claim.set('note', 'hi');
    const wire: unknown = JSON.parse(JSON.stringify(claim.seal()));
    expect(live.apply(wire).revision).toBe(1);
    expect(live.read('note')).toBe('hi');
    expect(live.claims()).toHaveLength(0);
  });

  it('records the premise as fields and presence flags', () => {
    const live = board();
    const claim = live.open('a', { write: ['amountDue'] });
    claim.set('amountDue', 7);
    const sealed = claim.seal();
    expect(sealed.premise).toEqual([
      { field: 'amountDue', present: true, value: 0 },
      { field: 'status', present: true, value: 'paid' },
    ]);
    expect(sealed.claim).toBe('claim-1');
  });

  it('refuses to commit a session that was already sealed', () => {
    const live = board();
    const claim = live.open('a', { write: ['note'] });
    claim.set('note', 'hi');
    claim.seal();
    expect(refusal(() => claim.commit()).message).toContain('already sealed into a proposal');
  });

  it('refuses a proposal whose claim was released', () => {
    const live = board();
    const claim = live.open('a', { write: ['note'] });
    claim.set('note', 'hi');
    const sealed = claim.seal();
    claim.release();
    expect(refusal(() => live.apply(sealed)).code).toBe('claimClosed');
  });

  it('refuses a proposal replayed under another agent', () => {
    const live = board();
    const claim = live.open('a', { write: ['note'] });
    claim.set('note', 'hi');
    const stolen = { ...claim.seal(), agent: 'impostor' };
    const error = refusal(() => live.apply(stolen));
    expect(error.code).toBe('claimConflict');
    expect(error.detail.holder).toBe('a');
  });

  it('refuses a proposal that is not an object', () => {
    expect(refusal(() => board().apply('nope')).code).toBe('invalidProposal');
  });

  it('refuses a proposal with no writes', () => {
    const error = refusal(() => board().apply({ agent: 'a', claim: null, premise: [], writes: [] }));
    expect(error.code).toBe('emptyCommit');
  });

  it('refuses a proposal with no premise array', () => {
    const error = refusal(() =>
      board().apply({ agent: 'a', claim: null, writes: [{ field: 'note', value: 'hi' }] }),
    );
    expect(error.message).toContain('accepted on trust');
  });

  it('refuses a proposal that writes one field twice', () => {
    const error = refusal(() =>
      board().apply({
        agent: 'a',
        claim: null,
        basisRevision: 0,
        premise: [{ field: 'note', present: false, value: null }],
        writes: [
          { field: 'note', value: 'one' },
          { field: 'note', value: 'two' },
        ],
      }),
    );
    expect(error.code).toBe('invalidProposal');
  });

  it('refuses a premise entry with no presence flag', () => {
    const error = refusal(() =>
      board().apply({
        agent: 'a',
        claim: null,
        basisRevision: 0,
        premise: [{ field: 'note', value: null }],
        writes: [{ field: 'note', value: 'hi' }],
      }),
    );
    expect(error.message).toContain('present to true or false');
  });

  it('refuses a premise that mentions one field twice', () => {
    const error = refusal(() =>
      board().apply({
        agent: 'a',
        claim: null,
        basisRevision: 0,
        premise: [
          { field: 'note', present: false, value: null },
          { field: 'note', present: true, value: 'hi' },
        ],
        writes: [{ field: 'note', value: 'hi' }],
      }),
    );
    expect(error.code).toBe('invalidProposal');
  });

  it('refuses a proposal naming an undeclared field', () => {
    const error = refusal(() =>
      board().apply({
        agent: 'a',
        claim: null,
        basisRevision: 0,
        premise: [],
        writes: [{ field: 'ghost', value: 1 }],
      }),
    );
    expect(error.code).toBe('unknownField');
  });

  it('refuses a proposal claiming a claim id that never existed', () => {
    const error = refusal(() =>
      board().apply({
        agent: 'a',
        claim: 'claim-99',
        basisRevision: 0,
        premise: [{ field: 'note', present: false, value: null }],
        writes: [{ field: 'note', value: 'hi' }],
      }),
    );
    expect(error.code).toBe('claimClosed');
  });
});

describe('introspection', () => {
  it('reports version, writer, and revision per field', () => {
    const live = board();
    live.open('scribe', { write: ['note'] }).set('note', 'one').commit();
    live.open('scribe', { write: ['note'] }).set('note', 'two').commit();
    expect(live.inspect('note')).toEqual({
      field: 'note',
      present: true,
      value: 'two',
      version: 2,
      writer: 'scribe',
      revision: 2,
    });
  });

  it('attributes initial values to no agent', () => {
    expect(board().inspect('status')).toMatchObject({ writer: null, revision: 0, version: 1 });
  });

  it('returns a snapshot that does not move with the board', () => {
    const live = board();
    const before = live.snapshot();
    live.open('a', { write: ['note'] }).set('note', 'hi').commit();
    expect(before).toEqual({ revision: 0, values: { status: 'paid', amountDue: 0 } });
    expect(live.snapshot().revision).toBe(1);
  });

  it('refuses to inspect an undeclared field', () => {
    const error = refusal(() => board().inspect('ghost'));
    expect(error.code).toBe('unknownField');
    expect(error.message).toContain('Declared fields are: status, amountDue, note, meta');
  });

  it('refuses to read an undeclared field through a session', () => {
    expect(refusal(() => board().draft('a').read('ghost')).code).toBe('unknownField');
  });

  it('exposes what a session has staged without committing it', () => {
    const live = board();
    const claim = live.open('a', { write: ['note'] });
    claim.set('note', 'hi');
    expect([...claim.staged()]).toEqual([['note', 'hi']]);
    expect(live.read('note')).toBeUndefined();
  });
});
