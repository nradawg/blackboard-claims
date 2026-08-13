# blackboard-claims

Several agents write to one shared record. This decides which of their writes may land together, and refuses the ones that would record a decision nobody made.

```ts
import { Blackboard } from 'blackboard-claims';

const board = new Blackboard({
  fields: ['status', 'amountDue', 'currency', 'note'],
  invariants: [
    {
      name: 'refunded-order-owes-nothing',
      fields: ['status', 'amountDue'],        // every field the check reads
      check: (view) =>
        view.status !== 'refunded' || view.amountDue === 0
          ? true
          : `status is "refunded" but amountDue is ${JSON.stringify(view.amountDue)}`,
    },
  ],
  initial: { status: 'paid', amountDue: 0, currency: 'USD' },
});

const pricing = board.open('pricing', { write: ['amountDue'] });
const refund = board.open('refund', { write: ['status'] });

pricing.read('status');        // "paid", and now part of pricing's premise
pricing.set('amountDue', 249);
refund.set('status', 'refunded');

refund.commit();               // lands at revision 1
pricing.commit();              // throws BlackboardError, code "stalePremise"
```

The refusal reads:

> Agent "pricing" cannot commit: field "status" changed after this claim read it. The claim saw "paid" and the board now holds "refunded", written by agent "refund" at revision 1. "status" is constrained together with amountDue by invariant "refunded-order-owes-nothing", so a value written for amountDue is only meaningful against the "status" the claim read. Committing anyway would record a combination of values that no agent ever computed and none of them would have accepted. Release this claim, read the board again, recompute, and commit from a fresh claim.

## The merge that loses nothing and still records something false

Two obvious implementations, and the second one is worse.

**Last write wins on the whole object** drops a field somebody wrote. Refund publishes `{status: "refunded", amountDue: 0}`, pricing publishes `{status: "paid", amountDue: 249}`, and whichever call lands second erases the other. Nothing reports the loss, and the write that gets dropped is usually the one derived from the fresher read, because the agent that read later also finishes later.

**Field level merge** fixes the silence and creates something worse. Nothing is lost now:

```
refund writes   status    = "refunded"     (valid against the state refund read)
pricing writes  amountDue = 249            (valid against the state pricing read)
merged record   status "refunded", amountDue 249
```

That pair is a combination neither agent produced and neither would have accepted. Both writes validated. The merge validated nothing, because the rule it breaks spans two fields owned by two agents, and a per field check cannot see across that line. The record now says the customer was refunded and still owes money, and it will be read by whatever runs next as though somebody decided it.

## What this does instead

Fields that appear together in any invariant are **entangled**. Entanglement is transitive, so fields form connected components over the invariant spans, and `board.entanglementOf('status')` returns the whole component. A value for one field in a group is only meaningful relative to the current values of the rest of it.

Every commit passes three gates, in this order, before anything is written.

**Ownership.** `open(agent, { write })` takes exclusive write ownership of those fields, plus a read view of the whole board. A second claim on a held field is refused up front, naming the holder. A write to a field outside the claim is refused when it is staged, not at commit time.

**Premise.** The premise is everything the session read through `session.read`, plus the entanglement closure of everything it writes. Each of those fields has to still hold the value the session saw. This is the gate that catches the refund case: pricing never has to look at `status`, because the invariant already puts `status` in the closure of `amountDue`. An agent cannot opt out of a rule by not looking at the other half of it.

**Invariants.** Every invariant touching a written field is re-evaluated against the merged candidate: current board values with the staged writes applied. Not against either agent's private view, which is what each of them already validated against.

All three run before the board is touched, and the writes land as one step. A half applied commit would leave a state no agent proposed, which is the failure being prevented.

## The premise gate is stronger than the invariant gate, on purpose

An invariant only catches states you thought to declare invalid. If pricing had computed `amountDue = 0` instead of 249, the merged pair `{refunded, 0}` satisfies `refunded-order-owes-nothing`, and an invariant check alone waves it through. The zero was still computed against a `status` that no longer exists. It is correct by coincidence, and the next number will not be.

So the premise check refuses it, and says which field moved and what it moved from. Entanglement is what makes that possible: declaring the invariant is also declaring that the two fields have to be reasoned about together.

The comparison is by **value**, not by a version counter. A field that changed and changed back still holds the value the write was derived from, and the invariant gate re-checks the merged result anyway, so refusing on a bumped version alone would reject commits whose premise is intact.

## An invariant's field list is load-bearing

`fields` is not documentation. It decides which commits re-check the invariant and which fields count as entangled, so a check that quietly reads a field it did not declare would stop being re-evaluated exactly when that field changes.

The view handed to a check is a proxy that throws on any undeclared field:

```
Invariant "nosy" read field "amountDue", which is not in its declared fields (status).
Declared fields decide which commits re-check this invariant and which fields count as
entangled, so a check that reads outside them stops being re-evaluated exactly when the
hidden field changes. Add "amountDue" to this invariant's fields.
```

A check returns `true`, or a sentence explaining the violation. Returning `false` is refused. The explanation is the entire message the refused agent has to work from, and a boolean says a commit was rejected without saying which values caused it.

## Repairing a broken pair needs one claim over both fields

Once `amountDue` is 249, setting `status` to `"refunded"` on its own cannot be made to work, and the refusal says so:

> Agent "refund" cannot commit: the result would violate invariant "refunded-order-owes-nothing". The invariant reports: status is "refunded" but amountDue is 249. Repairing this needs status and amountDue to move together, and this claim does not own amountDue. Open one claim covering status, amountDue and write them in the same commit.

```ts
const repair = board.open('refund', { write: ['status', 'amountDue'] });
repair.set('status', 'refunded').set('amountDue', 0);
repair.commit();
```

## Agents that never take a claim

`board.draft(agent)` gives a session with a read view and no reservation, for an agent that works offline and proposes later. `session.seal()` freezes it into a plain `Proposal` that survives `JSON.stringify`, and `board.apply(proposal)` runs the same three gates in another process.

`apply` re-derives the entanglement closure and refuses a proposal that writes a field without recording what it saw for the rest of the group. A hand built proposal cannot skip the check by not mentioning the fields it would rather not think about.

## Known limitations

**Entanglement is transitive and can be too coarse.** If one invariant ties `status` to `amountDue` and another ties `amountDue` to `currency`, all three are one group, and a commit touching any of them is premised on all of them. That refuses some commits that would have turned out fine. Splitting an invariant into narrower ones splits the group; there is no way to declare a rule as one directional.

**Every write is a compare and set against the value the session saw.** There is no blind overwrite. An agent that wants to set a flag without caring what was there still has to open a session after the change it is racing.

**Claims are advisory within one process, and there is no deadlock detection.** Two agents that each hold half of what the other needs will both be refused until one of them releases. Nothing here times a claim out or breaks the tie.

**A refused commit does not release the claim.** That is deliberate, so the agent can inspect the board first, but it means an agent that abandons a session without calling `release()` leaves its fields reserved for the life of the process.

**`basisRevision` on a proposal is carried for observability only.** Commits are checked against the recorded premise values, never against the revision number, so a proposal built against an old revision still applies if every value it depended on is unchanged.

**There is no history and no persistence.** The board keeps the current value, its version, and who wrote it. Recovering what a field held three commits ago is not possible from here.

**Invariants are fixed at construction.** Adding one later would mean the board might already violate it and the entanglement groups every live session was opened against would be wrong, so it is not offered.

## Test

```bash
npm install
npm test   # 93 tests: cross field merges, stale premises, claim conflicts, malformed proposals
```

The first two tests build the naive field level and object level merges by hand and assert that they produce the broken record and the silent drop, so the failure this module prevents is visible next to the behavior that replaces it.

## License

MIT
