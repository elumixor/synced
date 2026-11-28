import { describe, expect, test } from "bun:test";
import { memoryStorage, model, syncedClient } from "../src/client";
import type { SyncRequest } from "../src/protocol";
import { SyncServer, syncedModel } from "../src/server";
import { MemoryLog, MemoryStore, makeRuntime, type Note, noteSchema } from "./harness";

/** Notes whose body loads lazily; `hidden` ids are ones the store refuses to load, as if no longer readable. */
function lazySetup(count: number, options: { lazyClient?: boolean } = {}) {
  const store = new MemoryStore<Note>();
  const hidden = new Set<string>();
  const notes = syncedModel({
    name: "notes",
    schema: noteSchema,
    store,
    lazy: {
      fields: ["body"],
      load: async (userId, ids) =>
        (await store.pull(userId, 0)).filter((envelope) => ids.includes(envelope.id) && !hidden.has(envelope.id)),
    },
  });
  const server = new SyncServer([notes], new MemoryLog());
  for (let i = 0; i < count; i++)
    store.put("u1", { id: `n${i}`, title: `Note ${i}`, body: `body ${i}`, pinned: false });
  const requests: SyncRequest[] = [];
  let gate: Promise<void> = Promise.resolve();
  let release = () => {};
  const hold = () => {
    gate = new Promise((resolve) => {
      release = resolve;
    });
    return () => release();
  };
  const runtime = makeRuntime();
  const memory = memoryStorage();
  const writes: string[] = [];
  const tracked = {
    ...memory,
    write: (key: string, value: string) => {
      writes.push(key);
      return memory.write(key, value);
    },
  };
  const client = syncedClient({
    models: { notes: model<Note>()(options.lazyClient === false ? {} : { lazy: ["body"] }) },
    transport: async (request) => {
      requests.push(request);
      // A held pull waits to be let go; a load-only request never does.
      if (request.pull !== false) await gate;
      return server.handle("u1", request);
    },
    storage: tracked,
    newId: runtime.newId,
    random: runtime.random,
    schedule: runtime.schedule,
    prefix: "lazy",
  });
  return { store, hidden, client, runtime, requests, writes, hold, notes: client.models.notes };
}

describe("lazy fields", () => {
  test("a first pull leaves lazy fields out", async () => {
    const { client, notes, requests } = lazySetup(3);
    await client.sync();
    expect(requests[0]?.load).toEqual({ notes: [] });
    expect(notes.all.map((note) => "body" in note)).toEqual([false, false, false]);
    expect(notes.loaded("n0")).toBe(false);
  });

  test("a client that never asks for lazy fields gets whole records", async () => {
    const { client, notes, requests } = lazySetup(2, { lazyClient: false });
    await client.sync();
    expect(requests[0]?.load).toBeUndefined();
    expect(notes.all.map((note) => note.body)).toEqual(["body 0", "body 1"]);
  });

  test("a record asked for arrives whole, without moving `since`", async () => {
    const { client, notes, requests } = lazySetup(3);
    await client.sync();
    const since = notes.since;
    notes.load("n1");
    await client.sync();
    expect(requests.at(-1)?.load?.notes?.[0]).toBe("n1");
    expect(notes.loaded("n1")).toBe(true);
    expect(notes.get("n1")?.body).toBe("body 1");
    expect(notes.since).toBe(since);
  });

  test("a record asked for before the first pull arrives whole with it", async () => {
    const { client, notes } = lazySetup(3);
    notes.load("n2");
    await client.sync();
    expect(notes.get("n2")?.body).toBe("body 2");
    expect(notes.loaded("n0")).toBe(false);
  });

  test("the rest load in the background, a batch per round", async () => {
    const { client, notes, runtime } = lazySetup(600);
    await client.sync();
    for (let i = 0; i < 6; i++) await runtime.settle();
    expect(notes.all.every((note) => notes.loaded(note.id))).toBe(true);
    expect(notes.get("n599")?.body).toBe("body 599");
  });

  test("a record asked for while a round is out is fetched at once, not after that round", async () => {
    const { client, notes, requests, hold } = lazySetup(3);
    await client.sync();
    const release = hold();
    const slow = client.sync();
    notes.load("n1");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(requests).toHaveLength(3);
    expect(requests[2]?.pull).toBe(false);
    expect(requests[2]?.load).toEqual({ notes: ["n1"] });
    expect(notes.loaded("n1")).toBe(true);
    release();
    await slow;
  });

  test("background batches are big and paced, so they don't crowd the first screen", async () => {
    const { client, notes, runtime, requests } = lazySetup(600);
    await client.sync();
    expect(runtime.delays()).toEqual([1_000]);
    await runtime.settle();
    expect(requests[1]?.load?.notes).toHaveLength(600);
    expect(notes.all.every((note) => notes.loaded(note.id))).toBe(true);
  });

  test("a round persists only the models it changed", async () => {
    const { client, notes, writes } = lazySetup(1);
    notes.load("n0");
    await client.sync();
    writes.length = 0;
    await client.sync();
    expect(writes.filter((key) => key.includes(":model:"))).toEqual([]);
  });

  test("a record the server never loads is not asked for again in the background", async () => {
    const { client, hidden, runtime, requests } = lazySetup(2);
    hidden.add("n0");
    await client.sync();
    for (let i = 0; i < 4; i++) await runtime.settle();
    const asked = requests.flatMap((request) => request.load?.notes ?? []);
    expect(asked.filter((id) => id === "n0")).toHaveLength(1);
    expect(runtime.delays()).toEqual([]);
  });

  test("a later change to a loaded record comes whole", async () => {
    const { client, notes, store } = lazySetup(1);
    notes.load("n0");
    await client.sync();
    store.put("u1", { id: "n0", title: "Renamed", body: "new body", pinned: false });
    await client.sync();
    expect(notes.get("n0")?.body).toBe("new body");
  });

  test("editing another field of an unloaded record leaves it unloaded and the body intact", async () => {
    const { client, notes, store } = lazySetup(1);
    await client.sync();
    notes.update("n0", { title: "Renamed" });
    await client.flush();
    expect(await store.read("u1", "n0")).toEqual({ id: "n0", title: "Renamed", body: "body 0", pinned: false });
    expect(notes.get("n0")?.title).toBe("Renamed");
  });

  test("a record created here counts as loaded", () => {
    const { notes } = lazySetup(0);
    const created = notes.create({ title: "New", body: "", pinned: false });
    expect(notes.loaded(created.id)).toBe(true);
  });

  test("signing out forgets what was asked", async () => {
    const { client, hidden, requests } = lazySetup(1);
    hidden.add("n0");
    await client.sync();
    await client.sync();
    await client.clear();
    await client.sync();
    await client.sync();
    const asked = requests.flatMap((request) => request.load?.notes ?? []);
    expect(asked).toEqual(["n0", "n0"]);
  });
});
