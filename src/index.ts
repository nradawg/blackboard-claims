/**
 * blackboard-claims: ownership claims for a shared agent blackboard, with
 * merges checked against cross field invariants.
 *
 * Several agents write to one shared record. The two obvious ways to let them
 * are both wrong, and the second one is worse than the first.
 *
 * LAST WRITE WINS ON THE WHOLE OBJECT drops a field somebody wrote. The refund
 * agent sets status to "refunded", the pricing agent sets amountDue to 249, and
 * whichever call lands second erases the other. The loss is silent, and the
 * write that gets dropped is usually the one derived from the fresher read,
 * because the agent that read later also finishes later.
 *
 * FIELD LEVEL MERGE fixes the silence and creates something worse. Nothing is
 * lost now: the record ends up saying status "refunded" and amountDue 249, a
 * combination neither agent produced and neither would have accepted. Each
 * write was valid against the state its author read. The merge validated
 * nothing, because the broken rule spans two fields owned by two agents, and no
 * per field check can see across that line.
 *
 * This module makes the join point explicit. Fields that appear together in any
 * invariant are entangled, and a write to one of them is checked against the
 * current values of the whole group, not against the values its author happened
 * to read. A commit lands only if
 *
 *   the claim owns every field it writes,
 *   every value the commit was derived from is still on the board, and
 *   every invariant that touches a written field holds on the merged result.
 *
 * Anything else is refused with a message naming the field that moved, the
 * value the agent saw, the value that is there now, and the rule that ties them
 * together. Refusing is the point: the alternative is a record that looks like
 * a decision somebody made.
 */

export {
  Blackboard,
  Session,
  type BlackboardOptions,
  type ClaimInfo,
  type CommitResult,
  type FieldInfo,
  type PremiseEntry,
  type Proposal,
  type WriteEntry,
} from './blackboard.js';

export {
  type EntanglementGroup,
  type Invariant,
  type InvariantView,
} from './invariants.js';

export {
  BlackboardError,
  type BlackboardErrorCode,
  type BlackboardErrorDetail,
  type Value,
} from './types.js';
