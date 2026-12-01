/**
 * What the client and the server say to each other about a set of records.
 *
 * One request carries every model at once — the queue of what the user did since the last round
 * trip, and how fresh their copy of each model is. One response carries the server's answer to
 * both: which of those writes landed, and everything that changed for anyone else meanwhile.
 * Batching them means a screen's writes and its reads can't disagree about what the server said,
 * and a burst of edits costs one request rather than one per edit.
 */

/** The identity every synced record has to carry, so a write can name what it changed. */
export interface Identified {
  readonly id: string;
}

/**
 * A record as the server knows it: its data, when the server last wrote it, and whether that
 * write was a deletion. Deletions travel as tombstones rather than absences — a client that has
 * been away has no other way to tell "gone" from "never seen".
 */
export interface Envelope<T extends Identified = Identified> {
  readonly id: string;
  /** Server clock, milliseconds. The only clock either side compares against. */
  readonly updatedAt: number;
  readonly deleted: boolean;
  /** Absent for a tombstone — there's nothing left to describe. */
  readonly data: T | null;
  /**
   * Fields left out of `data` because the response sends their value once in `shared`: each names
   * its value's index there. Only in a response to a request that said `shared`.
   */
  readonly refs?: Readonly<Record<string, number>>;
}

/**
 * Something the user did, before it's been given an identity to retry under.
 *
 * `update` carries only the fields that were touched, so two devices editing different fields of
 * one record merge instead of one erasing the other. `action` is the escape hatch: a write whose
 * meaning the server owns — sending the reply to an invitation, archiving a thread in Gmail,
 * moving a page in Notion — with the client saying only what the screen should show meanwhile.
 */
export type Intent<T extends Identified = Identified> =
  | { readonly kind: "create"; readonly model: string; readonly id: string; readonly data: T }
  | { readonly kind: "update"; readonly model: string; readonly id: string; readonly patch: Partial<T> }
  | { readonly kind: "delete"; readonly model: string; readonly id: string }
  | {
      readonly kind: "action";
      readonly model: string;
      readonly id: string;
      readonly name: string;
      readonly payload: unknown;
    };

/**
 * An intent on its way to the server, named by an id the client makes up so the server can
 * recognise the same write arriving twice. Retries are the normal case, not the exception: a
 * reply lost to a dropped connection is indistinguishable from a request that never arrived.
 */
export type Mutation<T extends Identified = Identified> = Intent<T> & { readonly mutationId: string };

export interface SyncRequest {
  /** Per model, the newest `updatedAt` this client already holds. Absent model = never synced. */
  readonly since: Readonly<Record<string, number>>;
  readonly mutations: readonly Mutation[];
  /**
   * Per model, the records whose lazy fields this client wants. Sent, even empty, only by a client
   * that loads lazy fields: its first pull of a model then leaves them out. A client that never
   * sends it gets whole records, as before.
   */
  readonly load?: Readonly<Record<string, readonly string[]>>;
  /**
   * `false` asks only for `load`: no pull, so `changes` comes back empty and `since` as sent. What a
   * client sends for a record a screen wants while its round trip is still out.
   */
  readonly pull?: false;
  /**
   * The client puts back values the response sends once (`SyncResponse.shared`). A client that never
   * says so gets every record whole, as before.
   */
  readonly shared?: true;
}

export interface SyncResponse {
  /** Per model, every record written at or after the client's `since`, tombstones included. */
  readonly changes: Readonly<Record<string, readonly Envelope[]>>;
  /** Per model, what the client should send as `since` next time. */
  readonly since: Readonly<Record<string, number>>;
  /** Mutations the server has durably applied — the client can forget them. */
  readonly applied: readonly string[];
  /** Mutations the server will never apply. The client drops them and shows the reason. */
  readonly rejected: readonly RejectedMutation[];
  /** Per model, the records `load` asked for, whole. One the caller can no longer read is left out. */
  readonly loaded?: Readonly<Record<string, readonly Envelope[]>>;
  /** Values many records in this response hold, sent once; an envelope's `refs` index into it. */
  readonly shared?: readonly unknown[];
}

export interface RejectedMutation {
  readonly mutationId: string;
  readonly reason: string;
}

/** A record's fields by name: `Identified` alone names only its id. */
const fieldsOf = (data: Identified | null) => data as unknown as Record<string, unknown> | null;

/**
 * Sends each value of a model's shared fields once when more than one record in the response
 * holds it: the schema a thousand pages of one kind all carry crosses the wire as one copy, and
 * each record names it by index. A value only one record holds stays where it is.
 */
export function shareValues(
  groups: readonly { readonly envelopes: readonly Envelope[]; readonly fields: readonly string[] }[],
): { readonly groups: readonly (readonly Envelope[])[]; readonly shared: readonly unknown[] } {
  const counts = new Map<string, number>();
  const eachShared = (envelope: Envelope, fields: readonly string[], visit: (field: string, key: string) => void) => {
    const data = fieldsOf(envelope.data);
    if (!data) return;
    for (const field of fields) if (data[field] !== undefined) visit(field, JSON.stringify(data[field]));
  };
  for (const { envelopes, fields } of groups)
    for (const envelope of envelopes)
      eachShared(envelope, fields, (_, key) => counts.set(key, (counts.get(key) ?? 0) + 1));
  const shared: unknown[] = [];
  const index = new Map<string, number>();
  const out = groups.map(({ envelopes, fields }) =>
    envelopes.map((envelope) => {
      const refs: Record<string, number> = {};
      eachShared(envelope, fields, (field, key) => {
        if ((counts.get(key) ?? 0) < 2) return;
        let at = index.get(key);
        if (at === undefined) {
          at = shared.push(fieldsOf(envelope.data)?.[field]) - 1;
          index.set(key, at);
        }
        refs[field] = at;
      });
      if (Object.keys(refs).length === 0) return envelope;
      const data = { ...fieldsOf(envelope.data) };
      for (const field of Object.keys(refs)) delete data[field];
      return { ...envelope, data: data as unknown as Identified, refs };
    }),
  );
  return { groups: out, shared };
}

/** The envelopes whole again: each `refs` field given its own copy of its shared value. */
export function expandValues(envelopes: readonly Envelope[], shared: readonly unknown[] | undefined): Envelope[] {
  return envelopes.map((envelope) => {
    if (!envelope.refs) return envelope;
    const { refs, ...rest } = envelope;
    if (!rest.data) return rest;
    const data = { ...fieldsOf(rest.data) };
    for (const [field, at] of Object.entries(refs)) data[field] = structuredClone(shared?.[at]);
    return { ...rest, data: data as unknown as Identified };
  });
}
