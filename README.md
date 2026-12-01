# @elumixor/synced

Optimistic writes, one queue, one rule:

```
what you see = what the server said + what it hasn't acknowledged yet
```

Every app that writes ends up building this: draw the change immediately, keep a copy on the
device, send it, reconcile whatever comes back. Written per screen it is four subtly different
implementations and a standing supply of race conditions. This is that, written once.

```bash
bun add @elumixor/synced      # or npm / pnpm
```

Framework-agnostic: reactivity and storage are adapters, so it runs against Svelte runes, a
React store, or nothing at all in tests. The server half is a four-method interface, so records
can live in Postgres, in Gmail, in a calendar — anywhere that can answer "what changed since".

## The rule

The view is recomputed from the confirmed records with the pending writes replayed over the top,
every time either half moves. Two things follow, and they're the reason this exists:

- **A response can't clobber an edit.** The edit is re-applied after the response lands, so a pull
  arriving mid-keystroke doesn't need a `dirty` flag to guard it.
- **A rejection needs no rollback.** The write stops being replayed, and the row is server truth
  again on the next frame.
- **Nothing unchanged is replaced.** A record, every value inside it, and the list keep their
  identity across a recompute unless their content changed, so the server acknowledging an edit
  never hands a screen a fresh copy of what it already shows (and never resets an input bound to it).

Writes carry an id the client makes up, so a retry after a dropped connection is free — the server
recognises the id and doesn't send the email, or make the calendar event, twice. That id is spent
the moment the write leaves the device: a later edit to the same record queues behind it rather
than being folded into it, because a mutation the server may already have logged would be answered
"already applied" and the folded-in edit would never be read.

Signing out ends the round trip that was in flight with it. An answer to a request the previous
account made is dropped rather than absorbed, and the device's copy goes with it — including keys
written by a model the app no longer configures.

## Client

```ts
const client = syncedClient({
  models: { categories: model<Category>()({}) },
  transport: (request) => api.sync.$post(request),
  storage: localStorageAdapter,
  signals: runeSignals,
});
await client.hydrate();

const categories = client.models.categories;
categories.all;                                   // reactive, ordered
categories.create({ name: "Deep work", ... });    // on screen before the request exists
categories.update(id, { name: "Focus" });         // patches, not whole records
categories.delete(id);

const one = categories.get(id);
if (one) one.name = "Focus";                      // same thing, written the way it reads
```

Reactivity and storage are adapters (`Signals`, `SyncedStorage`) so the core is plain TypeScript:
`$state` or a store on the app side, `localStorage` on the web (synchronously, so last session's
records are on screen in the first frame), Capacitor `Preferences` on a device, nothing at all in
the tests.

### Undo

Undo isn't a rollback — the server has usually applied the write already, and on a mailbox or a
calendar it certainly has. So it's a new write in the opposite direction, worked out when the
original was made:

```ts
client.transaction(() => {          // one press of undo, however many writes
  categories.update(id, { name });
  categories.update(id, { color });
});
client.undo();
client.redo();
```

Text typed into a field or an editor that keeps its own undo goes through `untracked`, so the
history holds the edits a person would undo one at a time, not every keystroke:

```ts
client.untracked(() => notes.update(id, { body }));
```

### Actions

Not every write is a field changing. An action is a write whose meaning belongs to the server —
answering an invitation, archiving a Gmail thread, moving a Notion page — with the client saying
only what the screen should show meanwhile, and what undoing it means:

```ts
model<Event>()({
  actions: {
    rsvp: {
      optimistic: (event, payload: { response: Response }) => ({ response: payload.response }),
      invert: (event, _payload) => ({ kind: "action", model: "events", id: event.id,
                                      name: "rsvp", payload: { response: event.response } }),
    },
  },
});
```

One action can draw on many records: `targets` names them, and `optimistic` runs on each. Moving a
hundred pages is then one write to send and one for the server to apply, not a hundred. `invert`
gets a `find` to read the others as they are now:

```ts
model<Page>()({
  actions: {
    move: {
      targets: ({ moves }: { moves: Record<string, { parentId: string }> }) => Object.keys(moves),
      optimistic: (page, { moves }) => moves[page.id] ?? {},
      invert: (page, { moves }, find) => ({ kind: "action", model: "pages", id: page.id, name: "move",
        payload: { moves: Object.fromEntries(Object.keys(moves).map((id) => [id, { parentId: find(id)?.parentId }])) } }),
    },
  },
});
```

## Server

A model says what its records look like, where they live, and what can be done to one. "Where they
live" is an interface, not a table: `pull`, `read`, `create`, `update`, `remove`. Back it with
your ORM, with somebody else's API, with anything that can answer "what changed since".

```ts
const categories = syncedModel({
  name: "categories",
  schema: categorySchema,
  store: drizzleCategories,
  writable: (category) => !category.isBuffer,     // server-managed rows refuse client writes
  actions: { archive: action(z.object({}), archiveCategory) },
});

const sync = new SyncServer([categories], mutationLog);
```

`SyncServer.handle` applies the batch in order, remembers the mutation ids it has carried out, and
answers with everything that changed. A write it will never accept comes back named and reasoned,
and the rest of the batch still lands. A write that failed for a reason a retry could fix isn't
rejected — it throws, and the client tries the whole request again with its queue intact.

### Lazy fields

A field too heavy for a first pull — a page's body — can stay on the server until it is needed.
The server model names it and says how to load records whole; the client spec names it too.

```ts
const pages = syncedModel({ name: "pages", schema, store, lazy: { fields: ["body"], load: loadPages } });
const pagesSpec = model<Page>()({ lazy: ["body"] });

pages.load(id);      // whole in the next round trip
pages.loaded(id);    // false until then: don't draw an editor over a missing body
```

A client that loads lazy fields gets its first pull of the model without them (the store's `pull`
is told which fields it may skip). Then each round trip asks for what screens called `load` on,
plus a background batch of the records still missing them, until all are held — so search and
offline still see every record, just not on the first frame. A client that never names lazy
fields gets whole records, as before.

Background batches hold up to `loadBatch` records (default 1000) and wait `loadDelayMs` (default
1000 ms) between them, so they never compete with a first paint. A `load` called while a round trip
is out does not wait for it: it goes at once in its own load-only request (`pull: false`), which
the server answers without pulling changes. Only the models a round changed are persisted again.

### Shared fields

A field many records repeat — the schema every page of one kind carries — can cross the wire once
per response. The server model names it; the client needs nothing.

```ts
const pages = syncedModel({ name: "pages", schema, store, shared: ["schema", "traits"] });
```

The client says it puts shared values back (`shared: true` on every request). The server then sends
each value of those fields that two or more records in the response hold once, in `shared`, and
each record names it by index in its envelope's `refs`. The client gives each record its own copy
before absorbing it, so screens and storage only ever see whole records. A client that never says
so gets whole records, as before.

## Tests

`bun test` — 100% of lines and functions, enforced (`bunfig.toml`), so an untested branch fails
the run rather than showing up in a coverage report nobody reads. `bun run test:watch` while
working; `bun run test:coverage` writes lcov to `coverage/`.

Two files: `test/sync.test.ts` is the behaviour the library promises — optimism, rejection, a
response landing mid-edit, lost replies, offline bursts, restarts, tombstones, undo and redo.
`test/edges.test.ts` is the half-happening cases, where being nearly right is worse than failing:
a reply lost after the server applied the write, a sign-out under a request in flight, an answer
describing a row older than the one already held, a tombstone arriving late, a client creating a
row the server manages itself, a store that is down versus a store that says no.
