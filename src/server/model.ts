import type { z } from "zod";
import type { Envelope, Identified, Mutation } from "../protocol";

/**
 * Where a model's records actually live.
 *
 * For most models that's a table, and these four methods are four queries. For some it isn't:
 * a model can be backed by Google Calendar, a Gmail mailbox, a Notion database — anything that
 * can answer "what changed since" and take a write. The sync loop, the retries, the ordering and
 * the client's optimism are the same either way, which is the point of putting them here once.
 *
 * Every method returns the record as it stands afterwards, stamped with the server's clock. That
 * stamp is the only thing the client compares against, so it has to come from whatever wrote it.
 */
export interface SyncedStore<T extends Identified> {
  /**
   * Everything written at or after `since`, tombstones included, oldest first. `omit` names the
   * model's lazy fields when this pull leaves them out: a store may skip reading them, and whatever
   * it returns for them is dropped anyway.
   */
  pull(userId: string, since: number, omit?: readonly (keyof T & string)[]): Promise<readonly Envelope<T>[]>;
  /** One record as it stands, or null if this user has none by that id. */
  read(userId: string, id: string): Promise<T | null>;
  /**
   * Adds the record under the id the client chose. Called again with the same id when a step is
   * redone after being undone, so it has to bring a deleted record back rather than complain.
   */
  create(userId: string, record: T): Promise<Envelope<T>>;
  /** Writes only the fields in `patch`; anything absent is left exactly as it was. */
  update(userId: string, id: string, patch: Partial<T>): Promise<Envelope<T>>;
  remove(userId: string, id: string): Promise<Envelope<T>>;
}

/** A server-owned write the client can ask for by name — an RSVP, an archive, a share. */
export interface ActionHandler<T extends Identified, P> {
  readonly payload: z.ZodType<P>;
  run(userId: string, id: string, payload: P): Promise<Envelope<T>>;
}

/**
 * What a model's actions have to look like, with the payload types erased — a schema for one
 * payload type isn't assignable to a schema for another, so the constraint can only ask for the
 * shape. `action()` is what keeps a handler's payload and its schema honest with each other.
 */
export interface ErasedActionHandler<T extends Identified> {
  readonly payload: { parse(value: unknown): unknown };
  run(userId: string, id: string, payload: never): Promise<Envelope<T>>;
}

export type ActionHandlers<T extends Identified> = Readonly<Record<string, ErasedActionHandler<T>>>;

/** Ties an action's payload schema to the handler that reads it, so neither can drift. */
export function action<T extends Identified, P>(
  payload: z.ZodType<P>,
  run: (userId: string, id: string, payload: P) => Promise<Envelope<T>>,
): ActionHandler<T, P> {
  return { payload, run };
}

/** A write that will never succeed, however often it's retried. The client is told why. */
export class RejectedError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = "RejectedError";
  }
}

/** A model as the sync loop sees it, once it has stopped caring what kind of record it holds. */
export interface AnySyncedModel {
  readonly name: string;
  /** `lazy` = the client loads lazy fields on demand, so a first pull leaves them out. */
  pull(userId: string, since: number, lazy?: boolean): Promise<readonly Envelope[]>;
  /** Fields whose values many records repeat: sent once per response to a client that puts them back. */
  readonly shared: readonly string[];
  /** The records `ids` names, whole; none for a model without lazy fields. */
  load(userId: string, ids: readonly string[]): Promise<readonly Envelope[]>;
  apply(userId: string, mutation: Mutation): Promise<Envelope>;
}

/**
 * Fields too heavy for a first pull — a page's body, a message's text. A client that says it loads
 * them gets its first copy of the model without them, then asks for the records it needs whole.
 */
export interface LazyFields<T extends Identified> {
  readonly fields: readonly (keyof T & string)[];
  /** The records by these ids this user can read, whole. One they can't read is left out. */
  load(userId: string, ids: readonly string[]): Promise<readonly Envelope<T>[]>;
}

export interface SyncedModelOptions<Schema extends z.ZodObject, T extends Identified> {
  readonly name: string;
  /** The whole record, as both sides agree it looks. Patches are validated against its partial. */
  readonly schema: Schema;
  readonly store: SyncedStore<T>;
  readonly actions?: ActionHandlers<T>;
  /** Rejects writes to rows the server manages itself — the buffer category, say. */
  readonly writable?: (record: T) => boolean;
  readonly lazy?: LazyFields<T>;
  /**
   * Fields whose values many records repeat — a schema every record of one kind carries. A client
   * that says it puts them back gets each value once per response (`shareValues`).
   */
  readonly shared?: readonly (keyof T & string)[];
}

/**
 * One model, as the server defines it: what its records look like, where they live, and what can
 * be done to one. Validation happens here rather than in the route, so a bad write is rejected
 * by name and the rest of the batch still lands.
 */
export class SyncedModel<Schema extends z.ZodObject = z.ZodObject, T extends Identified = z.infer<Schema> & Identified>
  implements AnySyncedModel
{
  constructor(private readonly options: SyncedModelOptions<Schema, T>) {}

  get name() {
    return this.options.name;
  }

  get shared(): readonly string[] {
    return this.options.shared ?? [];
  }

  pull(userId: string, since: number, lazy = false): Promise<readonly Envelope<T>[]> {
    const fields = lazy && since === 0 ? this.options.lazy?.fields : undefined;
    if (!fields) return this.options.store.pull(userId, since);
    return this.options.store
      .pull(userId, since, fields)
      .then((pulled) =>
        pulled.map((envelope) => (envelope.data ? { ...envelope, data: without(envelope.data, fields) } : envelope)),
      );
  }

  async load(userId: string, ids: readonly string[]): Promise<readonly Envelope<T>[]> {
    const { lazy } = this.options;
    if (!lazy || ids.length === 0) return [];
    return lazy.load(userId, ids);
  }

  async apply(userId: string, mutation: Mutation): Promise<Envelope<T>> {
    const { store, schema, actions, writable } = this.options;
    if (mutation.kind === "create") {
      const record = schema.parse({ ...mutation.data, id: mutation.id }) as T;
      // Checked on the way in as well as on the way over: a client allowed to make a row the
      // server manages itself has made one nobody — including that client — can ever write to.
      if (writable && !writable(record)) throw new RejectedError(`This ${this.name} record is read-only.`);
      return store.create(userId, record);
    }

    if (writable) {
      const existing = await store.read(userId, mutation.id);
      if (existing && !writable(existing)) throw new RejectedError(`This ${this.name} record is read-only.`);
    }

    switch (mutation.kind) {
      case "update": {
        const parsed = schema.partial().parse(mutation.patch) as Record<string, unknown>;
        // A field's default fills in what the patch left out: only the fields it names are written.
        const named = Object.fromEntries(
          Object.keys(mutation.patch)
            .filter((key) => key in parsed)
            .map((key) => [key, parsed[key]]),
        );
        return store.update(userId, mutation.id, named as Partial<T>);
      }
      case "delete":
        return store.remove(userId, mutation.id);
      case "action": {
        const handler = actions?.[mutation.name];
        if (!handler) throw new RejectedError(`${this.name} has no action "${mutation.name}".`);
        return handler.run(userId, mutation.id, handler.payload.parse(mutation.payload) as never);
      }
    }
  }
}

/** `record` with `fields` gone as keys, not set to undefined: an absent key is how the client tells "not loaded". */
function without<T extends Identified>(record: T, fields: readonly string[]): T {
  const copy = { ...record } as Record<string, unknown>;
  for (const field of fields) delete copy[field];
  return copy as T;
}

export function syncedModel<Schema extends z.ZodObject>(
  options: SyncedModelOptions<Schema, z.infer<Schema> & Identified>,
) {
  return new SyncedModel(options);
}
