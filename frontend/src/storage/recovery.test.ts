// Real IndexedDB via `fake-indexeddb`, not a mock of `SessionStore` (AE2, U6 recovery invariants).
import "fake-indexeddb/auto";
import { describe, expect, it } from "vitest";
import { findCrashCandidates, recoverSession } from "./recovery";
import { type SegmentRecord, SessionStore } from "./sessionStore";

let dbCounter = 0;
function freshStore() {
  // maxBatchSegments: 1 flushes every append; batch rhythm is `sessionStore.test.ts`'s job.
  return new SessionStore({ dbName: `recovery-test-${dbCounter++}`, maxBatchSegments: 1 });
}

function segment(sessionId: string, seq: number): SegmentRecord {
  return { sessionId, seq, text: `segment ${seq}`, startMs: seq * 1000, endMs: seq * 1000 + 500 };
}

describe("findCrashCandidates (AE2, test scenario 1)", () => {
  it("a session with no clean close (status still active) is found as a crash candidate on the next start", async () => {
    const store = freshStore();
    await store.createSession("crashed-1", 1000);
    await store.appendSegment(segment("crashed-1", 0), 1000);

    const candidates = await findCrashCandidates(store);
    expect(candidates.map((s) => s.id)).toEqual(["crashed-1"]);
  });

  it("a cleanly stopped session is never a crash candidate (test scenario 3)", async () => {
    const store = freshStore();
    await store.createSession("clean-1", 1000);
    await store.appendSegment(segment("clean-1", 0), 1000);
    await store.closeSession("clean-1", 2000);

    const candidates = await findCrashCandidates(store);
    expect(candidates).toEqual([]);
  });

  it("distinguishes multiple sessions: only the still-active one is a candidate", async () => {
    const store = freshStore();
    await store.createSession("crashed-2", 1000);
    await store.appendSegment(segment("crashed-2", 0), 1000);

    await store.createSession("clean-2", 1000);
    await store.appendSegment(segment("clean-2", 0), 1000);
    await store.closeSession("clean-2", 2000);

    const candidates = await findCrashCandidates(store);
    expect(candidates.map((s) => s.id)).toEqual(["crashed-2"]);
  });
});

describe("recoverSession (test scenario 2: restore to lastSegmentSeq, no duplication, idempotent)", () => {
  it("restores every persisted segment up to lastSegmentSeq, in order, with no gaps introduced", async () => {
    const store = freshStore();
    await store.createSession("crashed-3", 1000);
    await store.appendSegment(segment("crashed-3", 0), 1000);
    await store.appendSegment(segment("crashed-3", 1), 1100);
    await store.appendSegment(segment("crashed-3", 2), 1200);

    const outcome = await recoverSession(store, "crashed-3", 5000);
    expect(outcome).not.toBeNull();
    expect(outcome!.segments.map((s) => s.seq)).toEqual([0, 1, 2]);
    expect(outcome!.session.lastSegmentSeq).toBe(2);
  });

  it("recovering transitions the session from active to closed (state diagram: Wiederherstellung -> Geschlossen)", async () => {
    const store = freshStore();
    await store.createSession("crashed-4", 1000);
    await store.appendSegment(segment("crashed-4", 0), 1000);

    const outcome = await recoverSession(store, "crashed-4", 5000);
    expect(outcome!.recovered).toBe(true);
    expect(outcome!.session.status).toBe("closed");

    const persisted = await store.getSession("crashed-4");
    expect(persisted?.status).toBe("closed");

    expect((await findCrashCandidates(store)).map((s) => s.id)).not.toContain("crashed-4");
  });
});

describe("recoverSession (test scenario 2: restore to lastSegmentSeq, no duplication, idempotent)", () => {
  it("never duplicates a segment even if the store was asked to append the same seq twice before recovery", async () => {
    const store = freshStore();
    await store.createSession("crashed-5", 1000);
    await store.appendSegment(segment("crashed-5", 0), 1000);
    await store.appendSegment(segment("crashed-5", 0), 1100); // e.g. a resumed worker re-sending, unsure it landed before the crash

    const outcome = await recoverSession(store, "crashed-5", 5000);
    expect(outcome!.segments).toHaveLength(1);
  });

  it("a second resume on an already-recovered (now closed) session is idempotent: identical result, no error, no re-mutation", async () => {
    const store = freshStore();
    await store.createSession("crashed-6", 1000);
    await store.appendSegment(segment("crashed-6", 0), 1000);
    await store.appendSegment(segment("crashed-6", 1), 1100);

    const first = await recoverSession(store, "crashed-6", 5000);
    const second = await recoverSession(store, "crashed-6", 9000);

    expect(first!.recovered).toBe(true); // first call actually performed the active -> closed transition
    expect(second!.recovered).toBe(false); // second call is a no-op transition-wise (already closed)
    expect(second!.session.status).toBe("closed");
    expect(second!.segments).toEqual(first!.segments); // identical restored data both times — no duplication, no loss
  });

  it("resuming a session that never existed returns null rather than throwing", async () => {
    const store = freshStore();
    const outcome = await recoverSession(store, "never-existed", 5000);
    expect(outcome).toBeNull();
  });

  it("resuming an empty (no segments yet) crashed session restores an empty, non-erroring segment list", async () => {
    const store = freshStore();
    await store.createSession("crashed-7", 1000);

    const outcome = await recoverSession(store, "crashed-7", 5000);
    expect(outcome!.segments).toEqual([]);
    expect(outcome!.session.status).toBe("closed");
  });
});

describe("crash-loss window: only FLUSHED segments survive (#14)", () => {
  // Pins the real torn-write window: the other tests flush every append, production batches.
  it("segments still batched in memory when the app dies are lost; flushed ones recover", async () => {
    const dbName = `recovery-tornwrite-${dbCounter++}`;
    const live = new SessionStore({ dbName, maxBatchSegments: 20, maxBatchIntervalMs: 1_000_000 });
    await live.createSession("crashed", 1000);
    await live.appendSegment(segment("crashed", 0), 1000);
    await live.appendSegment(segment("crashed", 1), 1100);
    await live.flush(1200);
    await live.appendSegment(segment("crashed", 2), 1300); // never flushed: lost with the process

    const relaunch = new SessionStore({ dbName, maxBatchSegments: 20 });
    const candidates = await findCrashCandidates(relaunch);
    expect(candidates.map((s) => s.id)).toEqual(["crashed"]);

    const outcome = await recoverSession(relaunch, "crashed", 5000);
    expect(outcome!.segments.map((s) => s.seq)).toEqual([0, 1]);
    expect(outcome!.session.lastSegmentSeq).toBe(1);
  });
});
