import assert from "node:assert/strict";
import { test } from "node:test";
import { randomUUID } from "node:crypto";
import { ClientSessions, ClientSessionError } from "../../src/backend/client-sessions.ts";
import type { ClientSessionResult } from "../../src/api/contracts.ts";

function credential(result: ClientSessionResult): string {
  assert.equal(result.status, "connected");
  if (result.status !== "connected") throw new Error("Expected connected session");
  return result.credential;
}
function occupancy(result: ClientSessionResult): string {
  assert.equal(result.status, "occupied");
  if (result.status !== "occupied") throw new Error("Expected occupied session");
  return result.occupancyId;
}

test("acquisition retries are idempotent but neither retries nor business requests renew the 30s lease", t => {
  let now = 0;
  const sessions = new ClientSessions(() => now); t.after(() => sessions.close());
  const attemptId = randomUUID();
  const first = credential(sessions.acquire({ attemptId }));
  now = 29_999;
  assert.equal(credential(sessions.acquire({ attemptId })), first);
  assert.equal(sessions.require(first).aborted, false);
  now = 30_000;
  assert.throws(() => sessions.heartbeat(first), ClientSessionError);
  assert.throws(() => sessions.acquire({ attemptId }), ClientSessionError);
  assert.notEqual(credential(sessions.acquire({ attemptId: randomUUID() })), first);
});

test("only valid heartbeat renews ownership; old or malformed credentials cannot release or renew it", t => {
  let now = 0;
  const sessions = new ClientSessions(() => now); t.after(() => sessions.close());
  const first = credential(sessions.acquire({ attemptId: randomUUID() }));
  now = 10_000; sessions.heartbeat(first);
  now = 30_000; assert.equal(sessions.require(first).aborted, false);
  for (const invalid of [undefined, "a".repeat(64), "汉".repeat(64)]) {
    assert.throws(() => sessions.heartbeat(invalid), ClientSessionError);
    assert.throws(() => sessions.release(invalid), ClientSessionError);
  }
  now = 40_000; assert.throws(() => sessions.require(first), ClientSessionError);
});

test("a confirmed takeover atomically retires the old owner, while stale confirmations do not kick a newer owner", t => {
  const sessions = new ClientSessions(); t.after(() => sessions.close());
  const firstAttempt = randomUUID();
  const first = credential(sessions.acquire({ attemptId: firstAttempt }));
  const firstSignal = sessions.require(first);
  const secondAttempt = randomUUID();
  const firstOccupancy = occupancy(sessions.acquire({ attemptId: secondAttempt }));
  const second = credential(sessions.acquire({ attemptId: secondAttempt, replaceOccupancyId: firstOccupancy }));
  assert.ok(firstSignal.aborted);
  assert.throws(() => sessions.heartbeat(first), ClientSessionError);
  assert.throws(() => sessions.release(first), ClientSessionError);
  sessions.cancelAttempt(firstAttempt);
  assert.equal(sessions.require(second).aborted, false);
  const stale = sessions.acquire({ attemptId: randomUUID(), replaceOccupancyId: firstOccupancy });
  assert.notEqual(occupancy(stale), firstOccupancy);
  assert.equal(sessions.require(second).aborted, false);
});

test("cancelling an unanswered acquisition prevents its late request from acquiring ownership", t => {
  const sessions = new ClientSessions(); t.after(() => sessions.close());
  const attemptId = randomUUID();
  sessions.cancelAttempt(attemptId);
  assert.throws(() => sessions.acquire({ attemptId }), ClientSessionError);
  const active = credential(sessions.acquire({ attemptId: randomUUID() }));
  sessions.cancelAttempt(attemptId);
  assert.equal(sessions.require(active).aborted, false);
});

test("the expiry timer cleans idle subscriptions without waiting for another request; restart invalidates all credentials", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let now = 0;
  const sessions = new ClientSessions(() => now); t.after(() => sessions.close());
  const key = credential(sessions.acquire({ attemptId: randomUUID() }));
  const signal = sessions.require(key);
  now = 30_000; t.mock.timers.tick(30_000);
  assert.ok(signal.aborted);
  const next = credential(sessions.acquire({ attemptId: randomUUID() }));
  const nextSignal = sessions.require(next);
  sessions.close();
  assert.ok(nextSignal.aborted);
  const restarted = new ClientSessions(); t.after(() => restarted.close());
  assert.throws(() => restarted.require(next), ClientSessionError);
});
