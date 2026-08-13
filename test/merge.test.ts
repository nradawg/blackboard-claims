import { describe, expect, it } from 'vitest';
import { Blackboard, BlackboardError, type Invariant, type Value } from '../src/index.js';

/**
 * The scenario from the README: a refund agent and a pricing agent share one
 * order record, and the rule that ties them together spans a field each of them
 * owns.
 */
const refundedOwesNothing: Invariant = {
  name: 'refunded-order-owes-nothing',
  fields: ['status', 'amountDue'],
  check: (view) => {
    if (view['status'] !== 'refunded') return true;
    const due = view['amountDue'];
    if (due === undefined || due === 0) return true;
    return `status is "refunded" but amountDue is ${JSON.stringify(due)}, so the record says the customer was refunded and still owes money`;
  },
};

/** Chains currency to amountDue, which chains it transitively to status. */
const wholeAmountForZeroDecimal: Invariant = {
  name: 'zero-decimal-currency-has-whole-amount',
  fields: ['amountDue', 'currency'],
  check: (view) => {
    const due = view['amountDue'];
    if (view['currency'] !== 'JPY' || typeof due !== 'number') return true;
    return Number.isInteger(due) ? true : `currency is JPY, which has no minor unit, but amountDue is ${due}`;
  },
};

function orderBoard(): Blackboard {
  return new Blackboard({
    fields: ['status', 'amountDue', 'currency', 'note'],
    invariants: [refundedOwesNothing, wholeAmountForZeroDecimal],
    initial: { status: 'paid', amountDue: 0, currency: 'USD' },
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

describe('what the obvious implementations do', () => {
  const base = { status: 'paid', amountDue: 0 };
  const refundWrite = { status: 'refunded' };
  const pricingWrite = { amountDue: 249 };

  it('field level merge invents a record neither agent wrote', () => {
    const merged = { ...base, ...refundWrite, ...pricingWrite };
    expect(merged).toEqual({ status: 'refunded', amountDue: 249 });
    // Neither agent ever held this pair. The refund agent saw amountDue 0 and
    // the pricing agent saw status "paid", and the merge checked nothing,
    // because the rule it breaks spans both fields.
    expect(refundedOwesNothing.check(merged as unknown as Record<string, Value>)).toBeTypeOf('string');
  });

  it('object level last write wins silently drops a field somebody wrote', () => {
    // Each agent publishes the whole record as it understood it, and whichever
    // one lands second replaces the other. Nothing anywhere records the loss.
    const pricingRecord = { ...base, ...pricingWrite };
    const refundRecord = { ...base, ...refundWrite };
    const lastWriteWins = (writes: Array<typeof base>): typeof base => writes.reduce((_, next) => next);

    expect(lastWriteWins([pricingRecord, refundRecord]).amountDue).toBe(0);
    expect(lastWriteWins([refundRecord, pricingRecord]).status).toBe('paid');
  });
});

describe('the cross field merge this module refuses', () => {
  it('refuses the pricing write that was derived from a pre refund read', () => {
    const board = orderBoard();
    const pricing = board.open('pricing', { write: ['amountDue'] });
    const refund = board.open('refund', { write: ['status'] });

    expect(pricing.read('status')).toBe('paid');
    pricing.set('amountDue', 249);
    refund.set('status', 'refunded');

    refund.commit();
    const error = refusal(() => pricing.commit());
    expect(error.code).toBe('stalePremise');
  });

  it('names the field that moved and both values it held', () => {
    const board = orderBoard();
    const pricing = board.open('pricing', { write: ['amountDue'] });
    const refund = board.open('refund', { write: ['status'] });
    pricing.set('amountDue', 249);
    refund.set('status', 'refunded').commit();

    const error = refusal(() => pricing.commit());
    expect(error.detail.field).toBe('status');
    expect(error.detail.seen).toBe('paid');
    expect(error.detail.current).toBe('refunded');
    expect(error.message).toContain('"paid"');
    expect(error.message).toContain('"refunded"');
    expect(error.message).toContain('refunded-order-owes-nothing');
  });

  it('detects staleness even when the pricing agent never read the field', () => {
    const board = orderBoard();
    const pricing = board.open('pricing', { write: ['amountDue'] });
    const refund = board.open('refund', { write: ['status'] });
    // No pricing.read('status') anywhere. The entanglement puts it in the
    // premise regardless, which is the whole point: an agent cannot opt out of
    // a rule by not looking at the other half of it.
    pricing.set('amountDue', 249);
    refund.set('status', 'refunded').commit();

    expect(refusal(() => pricing.commit()).detail.field).toBe('status');
  });

  it('leaves the refund write in place and none of the refused one', () => {
    const board = orderBoard();
    const pricing = board.open('pricing', { write: ['amountDue'] });
    const refund = board.open('refund', { write: ['status'] });
    pricing.set('amountDue', 249);
    refund.set('status', 'refunded').commit();
    refusal(() => pricing.commit());

    expect(board.read('status')).toBe('refunded');
    expect(board.read('amountDue')).toBe(0);
    expect(board.revision).toBe(1);
    board.verify();
  });

  it('refuses the refund write when the pricing agent commits first', () => {
    const board = orderBoard();
    const pricing = board.open('pricing', { write: ['amountDue'] });
    const refund = board.open('refund', { write: ['status'] });
    refund.set('status', 'refunded');
    pricing.set('amountDue', 249).commit();

    const error = refusal(() => refund.commit());
    expect(error.code).toBe('stalePremise');
    expect(error.detail.field).toBe('amountDue');
  });

  it('refuses a status only write against a fresh read, by invariant', () => {
    const board = orderBoard();
    board.open('pricing', { write: ['amountDue'] }).set('amountDue', 249).commit();

    const retry = board.open('refund', { write: ['status'] });
    expect(retry.read('amountDue')).toBe(249);
    retry.set('status', 'refunded');

    const error = refusal(() => retry.commit());
    expect(error.code).toBe('invariantViolated');
    expect(error.detail.invariant).toBe('refunded-order-owes-nothing');
  });

  it('explains that one claim has to own both fields to repair it', () => {
    const board = orderBoard();
    board.open('pricing', { write: ['amountDue'] }).set('amountDue', 249).commit();
    const retry = board.open('refund', { write: ['status'] });
    retry.set('status', 'refunded');

    const error = refusal(() => retry.commit());
    expect(error.message).toContain('does not own amountDue');
    expect(error.message).toContain('Open one claim covering status, amountDue');
  });

  it('accepts the repair when one claim owns both fields', () => {
    const board = orderBoard();
    board.open('pricing', { write: ['amountDue'] }).set('amountDue', 249).commit();

    const repair = board.open('refund', { write: ['status', 'amountDue'] });
    repair.set('status', 'refunded').set('amountDue', 0);
    const result = repair.commit();

    expect(result.applied.map((entry) => entry.field).sort()).toEqual(['amountDue', 'status']);
    expect(board.read('status')).toBe('refunded');
    expect(board.read('amountDue')).toBe(0);
    board.verify();
  });

  it('refuses the broken pair even when one claim owns both fields', () => {
    const board = orderBoard();
    const claim = board.open('anyone', { write: ['status', 'amountDue'] });
    claim.set('status', 'refunded').set('amountDue', 249);

    const error = refusal(() => claim.commit());
    expect(error.code).toBe('invariantViolated');
    expect(error.message).toContain('still owes money');
    expect(board.read('status')).toBe('paid');
  });

  it('refuses a stale premise even when the invariant would still pass', () => {
    const board = orderBoard();
    const pricing = board.open('pricing', { write: ['amountDue'] });
    const refund = board.open('refund', { write: ['status'] });
    // amountDue 0 satisfies refunded-order-owes-nothing whatever status holds,
    // so the invariant gate alone would wave this through. The value was still
    // computed against a status that no longer exists.
    pricing.set('amountDue', 0);
    refund.set('status', 'refunded').commit();

    expect(refusal(() => pricing.commit()).code).toBe('stalePremise');
  });

  it('applies nothing at all when a two field commit is refused', () => {
    const board = orderBoard();
    const other = board.open('ops', { write: ['currency'] });
    other.set('currency', 'JPY').commit();

    const claim = board.open('pricing', { write: ['status', 'amountDue'] });
    claim.set('status', 'paid').set('amountDue', 12.5);
    const error = refusal(() => claim.commit());

    expect(error.detail.invariant).toBe('zero-decimal-currency-has-whole-amount');
    expect(board.read('amountDue')).toBe(0);
    expect(board.read('status')).toBe('paid');
    expect(board.revision).toBe(1);
  });

  it('keeps the claim held after a refused commit', () => {
    const board = orderBoard();
    const claim = board.open('anyone', { write: ['status', 'amountDue'] });
    claim.set('status', 'refunded').set('amountDue', 249);
    refusal(() => claim.commit());

    expect(board.claims()).toHaveLength(1);
    expect(refusal(() => board.open('other', { write: ['status'] })).code).toBe('claimConflict');
    claim.release();
    expect(board.claims()).toHaveLength(0);
  });
});

describe('entanglement', () => {
  it('is transitive across chained invariants', () => {
    const board = orderBoard();
    expect(board.entanglementOf('status')).toEqual(['amountDue', 'currency', 'status']);
    expect(board.entanglementOf('currency')).toEqual(['amountDue', 'currency', 'status']);
  });

  it('puts a transitively linked field into the premise', () => {
    const board = orderBoard();
    const refund = board.open('refund', { write: ['status'] });
    board.open('ops', { write: ['currency'] }).set('currency', 'JPY').commit();

    refund.set('status', 'settled');
    const error = refusal(() => refund.commit());
    expect(error.detail.field).toBe('currency');
    expect(error.message).toContain('entanglement group');
  });

  it('leaves an unconstrained field alone', () => {
    const board = orderBoard();
    expect(board.entanglementOf('note')).toEqual(['note']);

    const scribe = board.open('scribe', { write: ['note'] });
    board.open('refund', { write: ['status'] }).set('status', 'refunded').commit();
    scribe.set('note', 'called the customer');

    expect(scribe.commit().revision).toBe(2);
    expect(board.read('note')).toBe('called the customer');
  });
});

describe('agents that never take a claim', () => {
  it('refuses the second of two concurrent drafts', () => {
    const board = orderBoard();
    const pricing = board.draft('pricing');
    const refund = board.draft('refund');
    pricing.set('amountDue', 249);
    refund.set('status', 'refunded');

    refund.commit();
    expect(refusal(() => pricing.commit()).code).toBe('stalePremise');
  });

  it('refuses a draft that reaches into a claimed field', () => {
    const board = orderBoard();
    board.open('refund', { write: ['status'] });
    const sneak = board.draft('pricing');
    sneak.set('status', 'refunded');

    const error = refusal(() => sneak.commit());
    expect(error.code).toBe('claimConflict');
    expect(error.detail.holder).toBe('claim-1');
  });

  it('refuses a hand built proposal that omits the entangled field', () => {
    const board = orderBoard();
    const error = refusal(() =>
      board.apply({
        agent: 'pricing',
        claim: null,
        basisRevision: 0,
        premise: [
          { field: 'amountDue', present: true, value: 0 },
          { field: 'currency', present: true, value: 'USD' },
        ],
        writes: [{ field: 'amountDue', value: 249 }],
      }),
    );

    expect(error.code).toBe('invalidProposal');
    expect(error.detail.field).toBe('status');
    expect(error.message).toContain('refunded-order-owes-nothing');
  });
});
