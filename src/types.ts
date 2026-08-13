/**
 * Values, errors, and the normalizer that decides what is allowed onto the
 * board at all.
 *
 * Writes accept `unknown` rather than a `Value`. A blackboard is a boundary
 * between agents, and a proposal built by one process is applied by another, so
 * the value has to be checked at run time whatever the type system was told at
 * the call site. Typing the parameter would move the check to a place a cross
 * process caller never passes through.
 */

/** A JSON shaped value. Anything that does not survive a JSON round trip is refused. */
export type Value =
  | string
  | number
  | boolean
  | null
  | readonly Value[]
  | { readonly [key: string]: Value };

export type BlackboardErrorCode =
  | 'badConfig' /** The board, an invariant, or a check function is set up wrong. */
  | 'unknownField' /** A field name that was never declared. */
  | 'invalidValue' /** A value that cannot be stored without losing information. */
  | 'claimConflict' /** Another live claim already owns a field. */
  | 'notClaimed' /** A write to a field outside the session's claim. */
  | 'claimClosed' /** The session already committed, sealed, or released. */
  | 'emptyCommit' /** commit() with nothing staged. */
  | 'stalePremise' /** A value the write was derived from is no longer on the board. */
  | 'invariantViolated' /** The merged result would break a declared invariant. */
  | 'invalidProposal'; /** A hand built proposal is malformed or incomplete. */

export interface BlackboardErrorDetail {
  readonly field?: string;
  readonly invariant?: string;
  readonly agent?: string;
  readonly claim?: string;
  readonly holder?: string;
  readonly seen?: Value | undefined;
  readonly current?: Value | undefined;
  readonly reason?: string;
  readonly fields?: readonly string[];
}

export class BlackboardError extends Error {
  constructor(
    message: string,
    readonly code: BlackboardErrorCode,
    readonly detail: BlackboardErrorDetail = {},
  ) {
    super(message);
    this.name = 'BlackboardError';
  }
}

/** Throws. Exists so a refusal reads as one statement instead of six lines. */
export function fail(code: BlackboardErrorCode, detail: BlackboardErrorDetail, message: string): never {
  throw new BlackboardError(message, code, detail);
}

/** Renders a value for an error message. Truncated, because agents write large blobs. */
export function describe(value: Value | undefined): string {
  if (value === undefined) return 'unset';
  const text = JSON.stringify(value);
  if (text === undefined) return 'unset';
  return text.length > 120 ? `${text.slice(0, 117)}...` : text;
}

export function normalizeForField(field: string, raw: unknown): Value {
  return normalizeValue(raw, field, field, new Set<object>());
}

function normalizeValue(raw: unknown, field: string, path: string, seen: Set<object>): Value {
  if (raw === null) return null;
  const kind = typeof raw;
  if (kind === 'string' || kind === 'boolean') return raw as string | boolean;

  if (kind === 'number') {
    const n = raw as number;
    // NaN is refused because a premise check compares the value a claim read
    // against the value on the board by equality, and NaN never satisfies that
    // against itself. A field holding NaN could not pass its own premise check,
    // so every later commit touching it would be refused forever.
    if (Number.isNaN(n)) {
      fail('invalidValue', { field }, `The value at ${path} is NaN, so it cannot be stored. A claim commits only if the values it read are still on the board, and that comparison is by equality, which NaN never satisfies against itself. Store null, or a string tag such as "unpriced", for a number that is not a number.`);
    }
    if (!Number.isFinite(n)) {
      fail('invalidValue', { field }, `The value at ${path} is ${n > 0 ? 'Infinity' : '-Infinity'}, so it cannot be stored. A proposal is serialized when it crosses a process boundary, and JSON turns a non finite number into null, which would silently change the value another agent reads back. Store a finite number, or null.`);
    }
    return n;
  }

  if (kind === 'undefined') {
    fail('invalidValue', { field }, `The value at ${path} is undefined, so it cannot be stored. This board distinguishes a field that was never written from a field written to an empty value, and undefined erases that distinction. Use null for a field meant to hold an empty value, and simply do not write a field that has no value yet.`);
  }
  if (kind === 'function' || kind === 'symbol' || kind === 'bigint') {
    fail('invalidValue', { field }, `The value at ${path} is a ${kind}, so it cannot be stored. Board values have to survive a JSON round trip so that a proposal built in one process means the same thing in another, and a ${kind} does not. Convert it to a string or a number first.`);
  }

  const obj = raw as object;
  if (seen.has(obj)) {
    fail('invalidValue', { field }, `The value at ${path} contains a cycle, so it cannot be stored. A cyclic value cannot be serialized into a proposal, and comparing it against the value a claim read would not terminate. Break the cycle, or store a reference such as an id instead of the object itself.`);
  }
  seen.add(obj);

  let out: Value;
  if (Array.isArray(obj)) {
    const source = obj as unknown[];
    const items: Value[] = [];
    for (let i = 0; i < source.length; i += 1) items.push(normalizeValue(source[i], field, `${path}[${i}]`, seen));
    out = Object.freeze(items);
  } else {
    const proto: unknown = Object.getPrototypeOf(obj);
    if (proto !== Object.prototype && proto !== null) {
      const label = obj.constructor?.name ?? 'object';
      fail('invalidValue', { field }, `The value at ${path} is a ${label}, so it cannot be stored. Only plain objects, arrays, strings, finite numbers, booleans, and null survive the JSON round trip a proposal goes through, and a ${label} would arrive at another agent as something else. Convert it first, for example to an ISO string or a number.`);
    }
    const record: { [key: string]: Value } = {};
    for (const key of Object.keys(obj)) {
      const value = normalizeValue((obj as Record<string, unknown>)[key], field, `${path}.${key}`, seen);
      // defineProperty rather than assignment. A key named __proto__, which
      // arrives intact from JSON.parse, would set the prototype instead of
      // creating a property, and the value would vanish without an error.
      Object.defineProperty(record, key, { value, enumerable: true, writable: true, configurable: true });
    }
    out = Object.freeze(record);
  }

  seen.delete(obj);
  // Frozen and detached from the caller's object graph, so a value handed back
  // by read() can be shared without a defensive copy at every call site.
  return out;
}

export function deepEqual(a: Value | undefined, b: Value | undefined): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined || a === null || b === null) return false;
  if (typeof a !== 'object' || typeof b !== 'object') return false;

  const aIsArray = Array.isArray(a);
  if (aIsArray !== Array.isArray(b)) return false;

  if (aIsArray) {
    const left = a as readonly Value[];
    const right = b as readonly Value[];
    if (left.length !== right.length) return false;
    for (let i = 0; i < left.length; i += 1) if (!deepEqual(left[i], right[i])) return false;
    return true;
  }

  const left = a as { readonly [key: string]: Value };
  const right = b as { readonly [key: string]: Value };
  const leftKeys = Object.keys(left);
  if (leftKeys.length !== Object.keys(right).length) return false;
  for (const key of leftKeys) {
    if (!Object.prototype.hasOwnProperty.call(right, key)) return false;
    if (!deepEqual(left[key], right[key])) return false;
  }
  return true;
}
