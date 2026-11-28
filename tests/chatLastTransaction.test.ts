/**
 * T-033: the Home chat list showed "5:30 AM" for every transaction.
 *
 * `chat.lastTransaction.date` is the calendar date the user picked, pinned to
 * UTC midnight, so it has no time of day: formatted in IST it always reads
 * 5:30 AM. The snapshot now also carries the transaction's `createdAt`, the
 * real moment it was added, which is what the details sheet shows.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import request from "supertest";
import "./mailbox.js";
import { clearMailbox } from "./mailbox.js";
import app from "../src/app.js";
import {
  connect,
  disconnect,
  resetDb,
  syncIndexes,
  registerUser,
  befriend,
  auth,
  type TestUser,
} from "./helpers.js";

beforeAll(async () => {
  await connect();
  await syncIndexes();
});
afterAll(disconnect);

let alice: TestUser;
let bob: TestUser;
let chatId: string;

beforeEach(async () => {
  await resetDb();
  clearMailbox();
  alice = await registerUser(app, { name: "Alice" });
  bob = await registerUser(app, { name: "Bob" });
  chatId = await befriend(app, alice, bob);
});

/** UTC midnight of today, as the App's `toApiDate` sends a picked date. */
const calendarDate = (): string => {
  const now = new Date();
  return new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()),
  ).toISOString();
};

const createTx = async (amount: number, date = calendarDate()) => {
  const res = await request(app)
    .post("/api/v1/txns/createtx")
    .set(auth(alice.accessToken))
    .send({ chatId, amount, date, from: alice.id, to: bob.id, remarks: "tea" })
    .expect(201);
  return res.body.txn as { _id: string; createdAt: string; date: string };
};

const lastTxOf = async (user: TestUser) => {
  const res = await request(app)
    .get("/api/v1/chats")
    .set(auth(user.accessToken))
    .expect(200);
  const chat = res.body.chats.find((c: { _id: string }) => c._id === chatId);
  return chat?.lastTransaction;
};

describe("chat.lastTransaction.createdAt (T-033)", () => {
  it("carries the transaction's createdAt, for both members", async () => {
    const txn = await createTx(500);

    for (const user of [alice, bob]) {
      const last = await lastTxOf(user);
      expect(last.amount).toBe(500);
      expect(last.date).toBe(txn.date);
      expect(last.createdAt).toBe(txn.createdAt);
    }
  });

  it("keeps the creation time after an edit, not the edit time", async () => {
    const txn = await createTx(500);
    await new Promise((r) => setTimeout(r, 20));

    await request(app)
      .put(`/api/v1/txns/edittx/${txn._id}`)
      .set(auth(alice.accessToken))
      .send({ amount: 750 })
      .expect(200);

    const last = await lastTxOf(alice);
    expect(last.amount).toBe(750);
    expect(last.createdAt).toBe(txn.createdAt);
  });

  it("follows the transaction the snapshot describes when one is deleted", async () => {
    // Same calendar date: the snapshot breaks the tie on `_id`, so `newer`
    // is the latest without dating `older` into a possibly closed month.
    const older = await createTx(100);
    const newer = await createTx(200);
    expect((await lastTxOf(alice)).createdAt).toBe(newer.createdAt);

    // Only a rejected transaction can be deleted.
    await request(app)
      .post("/api/v1/txns/reviewtx")
      .set(auth(bob.accessToken))
      .send({ txnId: newer._id, action: "reject", remark: "wrong amount" })
      .expect(200);
    expect((await lastTxOf(alice)).createdAt).toBe(newer.createdAt);

    await request(app)
      .delete(`/api/v1/txns/deletetx/${newer._id}`)
      .set(auth(alice.accessToken))
      .expect(200);

    const last = await lastTxOf(alice);
    expect(last.amount).toBe(100);
    expect(last.createdAt).toBe(older.createdAt);
  });
});

describe("Home chat order on the same day (T-033 review)", () => {
  /**
   * Every chat with a transaction today has the same `lastTransaction.date`
   * (UTC midnight), so sorting on it alone returned tied chats in storage
   * order. Once the cards show real times that reads as out of order, e.g.
   * 11:12 PM, 9:00 AM, 5:30 PM. Ties now break on `createdAt`, newest first.
   */
  it("lists same-day chats by when their last transaction was added", async () => {
    const carol = await registerUser(app, { name: "Carol" });
    const carolChatId = await befriend(app, alice, carol); // created after Bob's

    const send = (toChat: string, to: TestUser, amount: number) =>
      request(app)
        .post("/api/v1/txns/createtx")
        .set(auth(alice.accessToken))
        .send({
          chatId: toChat,
          amount,
          date: calendarDate(),
          from: alice.id,
          to: to.id,
          remarks: "same day",
        })
        .expect(201);

    // Bob's (older) chat gets the earlier transaction, Carol's the later one,
    // so storage order (Bob, Carol) is the wrong answer.
    await send(chatId, bob, 100);
    await new Promise((r) => setTimeout(r, 20));
    await send(carolChatId, carol, 200);

    const res = await request(app)
      .get("/api/v1/chats")
      .set(auth(alice.accessToken))
      .expect(200);
    expect(res.body.chats.map((c: { _id: string }) => c._id)).toEqual([
      carolChatId,
      chatId,
    ]);
  });
});
