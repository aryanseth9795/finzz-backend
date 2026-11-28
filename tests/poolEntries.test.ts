/**
 * T-029: pool entries at the friend-ledger level.
 *
 * pending → verified | rejected, edit / edit & resubmit and delete by the
 * adder before verification, guarded state changes with `expectedUpdatedAt`,
 * rejected entries left out of every total, closed pools read-only, 404 for
 * non-members.
 */
import {
  describe,
  it,
  expect,
  beforeAll,
  afterAll,
  beforeEach,
} from "vitest";
import request from "supertest";
import mongoose from "mongoose";
import "./mailbox.js";
import { clearMailbox } from "./mailbox.js";
import app from "../src/app.js";
import { Pool } from "../src/models/poolModel.js";
import { PoolTx, poolTxStatus } from "../src/models/poolTxModel.js";
import { Notification } from "../src/models/notificationModel.js";
import {
  connect,
  disconnect,
  resetDb,
  syncIndexes,
  registerUser,
  auth,
  adminCookie,
  type TestUser,
} from "./helpers.js";

beforeAll(async () => {
  await connect();
  await syncIndexes();
});
afterAll(disconnect);

let alice: TestUser; // admin
let bob: TestUser;
let carol: TestUser;
let outsider: TestUser;
let poolId: string;

beforeEach(async () => {
  await resetDb();
  clearMailbox();
  alice = await registerUser(app, { name: "Alice" });
  bob = await registerUser(app, { name: "Bob" });
  carol = await registerUser(app, { name: "Carol" });
  outsider = await registerUser(app, { name: "Eve" });
  const created = await request(app)
    .post("/api/v1/pools/create")
    .set(auth(alice.accessToken))
    .send({ name: "Goa Trip" })
    .expect(201);
  poolId = created.body.pool._id;
  for (const u of [bob, carol]) {
    await request(app)
      .post(`/api/v1/pools/${poolId}/add-member`)
      .set(auth(alice.accessToken))
      .send({ userId: u.id })
      .expect(200);
  }
});

const addTx = async (
  user: TestUser,
  amount = 5000,
  type: "credit" | "debit" = "credit",
  date = new Date().toISOString(),
) => {
  const res = await request(app)
    .post("/api/v1/pools/tx/create")
    .set(auth(user.accessToken))
    .send({ poolId, amount, type, date, remarks: "share" })
    .expect(201);
  return res.body.poolTx;
};

const review = (
  user: TestUser,
  txnId: string,
  action: "verify" | "reject",
  extra: Record<string, unknown> = {},
) =>
  request(app)
    .post("/api/v1/pools/tx/review")
    .set(auth(user.accessToken))
    .send({ txnId, action, ...extra });

const legacyVerify = (user: TestUser, txnId: string) =>
  request(app)
    .post("/api/v1/pools/tx/verify")
    .set(auth(user.accessToken))
    .send({ txnId });

const edit = (user: TestUser, txnId: string, body: Record<string, unknown>) =>
  request(app)
    .put(`/api/v1/pools/tx/${txnId}`)
    .set(auth(user.accessToken))
    .send(body);

const del = (user: TestUser, txnId: string) =>
  request(app)
    .delete(`/api/v1/pools/tx/${txnId}`)
    .set(auth(user.accessToken));

const stats = async (user: TestUser = alice) =>
  (
    await request(app)
      .get(`/api/v1/pools/${poolId}/stats`)
      .set(auth(user.accessToken))
      .expect(200)
  ).body.stats;

const closePool = () =>
  request(app)
    .put(`/api/v1/pools/${poolId}/close`)
    .set(auth(alice.accessToken))
    .expect(200);

const leave = (user: TestUser) =>
  request(app)
    .post(`/api/v1/pools/${poolId}/leave`)
    .set(auth(user.accessToken))
    .expect(200);

// ─────────────────────────────────────────────────────────────────────────────
describe("status of old documents (no `status` field)", () => {
  it("reads a legacy verified row as verified even after Mongoose hydration", async () => {
    const raw = await PoolTx.collection.insertOne({
      poolId: new mongoose.Types.ObjectId(poolId),
      amount: 100,
      type: "credit",
      date: new Date(),
      addedBy: new mongoose.Types.ObjectId(alice.id),
      verified: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    const hydrated = await PoolTx.findById(raw.insertedId);
    // The schema default fills `status: "pending"` into the hydrated doc.
    expect(poolTxStatus(hydrated)).toBe("verified");
    const lean = await PoolTx.findById(raw.insertedId).lean();
    expect(poolTxStatus(lean)).toBe("verified");
  });

  it("reads a legacy unverified row as pending, and it can be rejected", async () => {
    const raw = await PoolTx.collection.insertOne({
      poolId: new mongoose.Types.ObjectId(poolId),
      amount: 100,
      type: "credit",
      date: new Date(),
      addedBy: new mongoose.Types.ObjectId(alice.id),
      verified: false,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    const res = await review(bob, String(raw.insertedId), "reject").expect(200);
    expect(res.body.poolTx.status).toBe("rejected");
  });

  it("new entries start as pending with editCount 0", async () => {
    const tx = await addTx(alice);
    expect(tx.status).toBe("pending");
    expect(tx.verified).toBe(false);
    expect(tx.editCount).toBe(0);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe("validation", () => {
  it("rejects a bad txnId, action or too-long remark", async () => {
    await review(bob, "nope", "verify").expect(400);
    await request(app)
      .post("/api/v1/pools/tx/review")
      .set(auth(bob.accessToken))
      .send({ txnId: new mongoose.Types.ObjectId().toString(), action: "approve" })
      .expect(400);
    const tx = await addTx(alice);
    await review(bob, tx._id, "reject", { remark: "x".repeat(201) }).expect(400);
  });

  it("caps remarks at 200 characters on add and edit alike", async () => {
    await request(app)
      .post("/api/v1/pools/tx/create")
      .set(auth(alice.accessToken))
      .send({
        poolId,
        amount: 10,
        type: "credit",
        date: new Date().toISOString(),
        remarks: "x".repeat(201),
      })
      .expect(400);
    const tx = await addTx(alice);
    await edit(alice, tx._id, { remarks: "x".repeat(201) }).expect(400);
    await edit(alice, tx._id, { remarks: "x".repeat(200) }).expect(200);
  });

  it("rejects a bad edit body", async () => {
    const tx = await addTx(alice);
    await edit(alice, tx._id, { amount: -5 }).expect(400);
    await edit(alice, tx._id, { type: "loan" }).expect(400);
    await edit(alice, tx._id, { date: "yesterday" }).expect(400);
    await edit(alice, "bad-id", { amount: 5 }).expect(400);
    await del(alice, "bad-id").expect(400);
  });

  it("rejects a bad pool id on the list", async () => {
    await request(app)
      .get("/api/v1/pools/tx/not-an-id")
      .set(auth(alice.accessToken))
      .expect(400);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe("verify and reject", () => {
  it("another member verifies; the adder is notified with the poolId", async () => {
    const tx = await addTx(alice);
    const res = await review(bob, tx._id, "verify").expect(200);
    expect(res.body.poolTx.status).toBe("verified");
    expect(res.body.poolTx.verified).toBe(true);
    expect(res.body.poolTx.verifiedBy.name).toBe("Bob");
    const n = await Notification.findOne({ recipient: alice.id, type: "pool_tx_verified" }).lean();
    expect(n).not.toBeNull();
    expect((n as any).data.poolId).toBe(poolId);
  });

  it("the legacy /tx/verify route still verifies", async () => {
    const tx = await addTx(alice);
    const res = await legacyVerify(bob, tx._id).expect(200);
    expect(res.body.poolTx.status).toBe("verified");
  });

  it("another member rejects with a remark; the adder gets pool_tx_rejected", async () => {
    const tx = await addTx(alice, 5000);
    const res = await review(bob, tx._id, "reject", { remark: "galat amount" }).expect(200);
    expect(res.body.poolTx.status).toBe("rejected");
    expect(res.body.poolTx.verified).toBe(false);
    expect(res.body.poolTx.rejectedBy.name).toBe("Bob");
    expect(res.body.poolTx.rejectionRemark).toBe("galat amount");
    expect(res.body.poolTx.rejectedAt).toBeTruthy();
    const n = await Notification.findOne({ recipient: alice.id, type: "pool_tx_rejected" }).lean();
    expect(n).not.toBeNull();
    expect((n as any).data.poolId).toBe(poolId);
    expect((n as any).body).toContain("galat amount");
  });

  it("the adder can't review their own entry", async () => {
    const tx = await addTx(alice);
    await review(alice, tx._id, "verify").expect(403);
    await review(alice, tx._id, "reject").expect(403);
  });

  it("a non-member gets 404, and so does a member who left", async () => {
    const tx = await addTx(alice);
    await review(outsider, tx._id, "verify").expect(404);
    await leave(carol);
    await review(carol, tx._id, "reject").expect(404);
  });

  it("a missing entry is 404", async () => {
    await review(bob, new mongoose.Types.ObjectId().toString(), "verify").expect(404);
  });

  it("a closed pool can't be reviewed", async () => {
    const tx = await addTx(alice);
    await closePool();
    await review(bob, tx._id, "verify").expect(400);
    await review(bob, tx._id, "reject").expect(400);
  });

  it("an entry can't be reviewed twice", async () => {
    const tx = await addTx(alice);
    await review(bob, tx._id, "verify").expect(200);
    const again = await review(carol, tx._id, "reject").expect(400);
    expect(again.body.poolTx.status).toBe("verified");
    const rejected = await addTx(alice);
    await review(bob, rejected._id, "reject").expect(200);
    await legacyVerify(carol, rejected._id).expect(400);
  });

  it("a verify and a reject racing: exactly one wins", async () => {
    const tx = await addTx(alice);
    const results = await Promise.all([
      review(bob, tx._id, "verify"),
      review(carol, tx._id, "reject"),
    ]);
    const codes = results.map((r) => r.status).sort();
    expect(codes[0]).toBe(200);
    expect(codes[1]).toBeGreaterThanOrEqual(400);
    const notifications = await Notification.countDocuments({
      recipient: alice.id,
      type: { $in: ["pool_tx_verified", "pool_tx_rejected"] },
    });
    expect(notifications).toBe(1);
  });

  it("a stale expectedUpdatedAt is 409 with the latest entry", async () => {
    const tx = await addTx(alice, 5000);
    await edit(alice, tx._id, { amount: 4000, expectedUpdatedAt: tx.updatedAt }).expect(200);
    const res = await review(bob, tx._id, "verify", { expectedUpdatedAt: tx.updatedAt }).expect(409);
    expect(res.body.poolTx.amount).toBe(4000);
    const fresh = await PoolTx.findById(tx._id).lean();
    expect(poolTxStatus(fresh)).toBe("pending");
  });

  it("the current expectedUpdatedAt verifies", async () => {
    const tx = await addTx(alice);
    await review(bob, tx._id, "verify", { expectedUpdatedAt: tx.updatedAt }).expect(200);
  });

  it("an old build (no expectedUpdatedAt) can't verify an edited entry", async () => {
    const tx = await addTx(alice);
    await edit(alice, tx._id, { amount: 4500 }).expect(200);
    const res = await legacyVerify(bob, tx._id).expect(409);
    expect(res.body.poolTx.amount).toBe(4500);
    // Reject still works without proof of version: it changes nothing in totals.
    await review(bob, tx._id, "reject").expect(200);
  });

  it("reject without a remark still notifies", async () => {
    const tx = await addTx(alice);
    await review(bob, tx._id, "reject").expect(200);
    expect(
      await Notification.countDocuments({ recipient: alice.id, type: "pool_tx_rejected" }),
    ).toBe(1);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe("edit and resubmit", () => {
  it("the adder edits a pending entry: still pending, editedAt and editCount set", async () => {
    const tx = await addTx(alice, 5000);
    const res = await edit(alice, tx._id, { amount: 4000, remarks: "fixed" }).expect(200);
    expect(res.body.poolTx.amount).toBe(4000);
    expect(res.body.poolTx.remarks).toBe("fixed");
    expect(res.body.poolTx.status).toBe("pending");
    expect(res.body.poolTx.editCount).toBe(1);
    expect(res.body.poolTx.editedAt).toBeTruthy();
    expect(res.body.poolTx.addedBy.name).toBe("Alice");
    const again = await edit(alice, tx._id, { amount: 3000 }).expect(200);
    expect(again.body.poolTx.editCount).toBe(2);
  });

  it("editing a rejected entry resubmits it as pending and clears the reject", async () => {
    const tx = await addTx(alice, 5000);
    await review(bob, tx._id, "reject", { remark: "wrong" }).expect(200);
    const res = await edit(alice, tx._id, { amount: 4000 }).expect(200);
    expect(res.body.poolTx.status).toBe("pending");
    expect(res.body.poolTx.rejectedBy).toBeUndefined();
    expect(res.body.poolTx.rejectedAt).toBeUndefined();
    expect(res.body.poolTx.rejectionRemark).toBeUndefined();
    // And it can be verified afterwards.
    await review(bob, tx._id, "verify", { expectedUpdatedAt: res.body.poolTx.updatedAt }).expect(200);
  });

  it("only the adder can edit", async () => {
    const tx = await addTx(alice);
    await edit(bob, tx._id, { amount: 1 }).expect(403);
  });

  it("a verified entry can't be edited", async () => {
    const tx = await addTx(alice);
    await review(bob, tx._id, "verify").expect(200);
    const res = await edit(alice, tx._id, { amount: 1 }).expect(403);
    // The latest entry rides along so a stale phone can show it.
    expect(res.body.poolTx.status).toBe("verified");
  });

  it("an edit after a verify that landed first is 409", async () => {
    const tx = await addTx(alice, 5000);
    await review(bob, tx._id, "verify").expect(200);
    const res = await edit(alice, tx._id, {
      amount: 1,
      expectedUpdatedAt: tx.updatedAt,
    });
    expect([403, 409]).toContain(res.status);
    const fresh = await PoolTx.findById(tx._id).lean();
    expect((fresh as any).amount).toBe(5000);
  });

  it("an edit racing a verify never leaves an edited amount verified", async () => {
    const tx = await addTx(alice, 5000);
    await Promise.all([
      edit(alice, tx._id, { amount: 1 }),
      review(bob, tx._id, "verify", { expectedUpdatedAt: tx.updatedAt }),
    ]);
    const fresh: any = await PoolTx.findById(tx._id).lean();
    if (poolTxStatus(fresh) === "verified") expect(fresh.amount).toBe(5000);
    else expect(fresh.amount).toBe(1);
  });

  it("a stale expectedUpdatedAt on edit is 409 with the latest entry", async () => {
    const tx = await addTx(alice, 5000);
    await edit(alice, tx._id, { amount: 4000 }).expect(200);
    const res = await edit(alice, tx._id, { amount: 3000, expectedUpdatedAt: tx.updatedAt }).expect(409);
    expect(res.body.poolTx.amount).toBe(4000);
  });

  it("a member who left, or a non-member, gets 404", async () => {
    const tx = await addTx(carol);
    await edit(outsider, tx._id, { amount: 1 }).expect(404);
    await leave(carol);
    await edit(carol, tx._id, { amount: 1 }).expect(404);
  });

  it("a closed pool can't be edited", async () => {
    const tx = await addTx(alice);
    await closePool();
    await edit(alice, tx._id, { amount: 1 }).expect(400);
  });

  it("an empty remarks string clears the remark", async () => {
    const tx = await addTx(alice);
    const res = await edit(alice, tx._id, { remarks: "" }).expect(200);
    expect(res.body.poolTx.remarks ?? "").toBe("");
  });

  it("an entry dated in an earlier month can still be edited and moved (no month rule)", async () => {
    const lastMonth = new Date();
    lastMonth.setUTCMonth(lastMonth.getUTCMonth() - 1, 15);
    const tx = await addTx(alice, 5000, "credit", lastMonth.toISOString());
    const twoMonths = new Date();
    twoMonths.setUTCMonth(twoMonths.getUTCMonth() - 2, 10);
    const res = await edit(alice, tx._id, { amount: 4000, date: twoMonths.toISOString() }).expect(200);
    expect(new Date(res.body.poolTx.date).toISOString()).toBe(twoMonths.toISOString());
  });

  it("type can be switched", async () => {
    const tx = await addTx(alice, 5000, "credit");
    const res = await edit(alice, tx._id, { type: "debit" }).expect(200);
    expect(res.body.poolTx.type).toBe("debit");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe("delete", () => {
  it("the adder deletes a pending entry", async () => {
    const tx = await addTx(alice);
    await del(alice, tx._id).expect(200);
    expect(await PoolTx.findById(tx._id)).toBeNull();
  });

  it("the adder deletes a rejected entry", async () => {
    const tx = await addTx(alice);
    await review(bob, tx._id, "reject").expect(200);
    await del(alice, tx._id).expect(200);
    expect(await PoolTx.findById(tx._id)).toBeNull();
  });

  it("a verified entry can't be deleted", async () => {
    const tx = await addTx(alice);
    await review(bob, tx._id, "verify").expect(200);
    const res = await del(alice, tx._id).expect(403);
    expect(res.body.poolTx.status).toBe("verified");
    expect(await PoolTx.findById(tx._id)).not.toBeNull();
  });

  it("only the adder deletes; non-members and leavers get 404", async () => {
    const tx = await addTx(carol);
    await del(bob, tx._id).expect(403);
    await del(outsider, tx._id).expect(404);
    await leave(carol);
    await del(carol, tx._id).expect(404);
  });

  it("a closed pool can't be deleted from", async () => {
    const tx = await addTx(alice);
    await closePool();
    await del(alice, tx._id).expect(400);
  });

  it("a delete racing a verify never deletes a verified entry", async () => {
    const tx = await addTx(alice);
    await Promise.all([del(alice, tx._id), review(bob, tx._id, "verify")]);
    const fresh = await PoolTx.findById(tx._id).lean();
    if (fresh) expect(poolTxStatus(fresh)).toBe("verified");
  });

  it("an entry from an earlier month can be deleted", async () => {
    const lastMonth = new Date();
    lastMonth.setUTCMonth(lastMonth.getUTCMonth() - 1, 15);
    const tx = await addTx(alice, 100, "credit", lastMonth.toISOString());
    await del(alice, tx._id).expect(200);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe("totals leave rejected entries out", () => {
  it("stats, balance and member breakdown exclude rejected; pending stays in", async () => {
    const a = await addTx(alice, 5000, "credit");
    await addTx(bob, 5000, "credit");
    const c = await addTx(carol, 3000, "debit");
    await review(bob, a._id, "verify").expect(200);
    // bob's credit stays pending, carol's debit is rejected
    await review(alice, c._id, "reject").expect(200);
    const s = await stats();
    expect(s.totalCredited).toBe(10000);
    expect(s.totalDebited).toBe(0);
    expect(s.netBalance).toBe(10000);
    const carolRow = s.memberBreakdown.find((m: any) => m.userId === carol.id);
    expect(carolRow.totalDebited).toBe(0);
  });

  it("a resubmitted entry counts again at its new amount", async () => {
    const tx = await addTx(alice, 5000, "debit");
    await review(bob, tx._id, "reject").expect(200);
    expect((await stats()).totalDebited).toBe(0);
    await edit(alice, tx._id, { amount: 4000 }).expect(200);
    expect((await stats()).totalDebited).toBe(4000);
  });

  it("the admin dashboard and pool detail totals exclude rejected", async () => {
    await addTx(alice, 5000, "credit");
    const bad = await addTx(alice, 700, "credit");
    await review(bob, bad._id, "reject").expect(200);
    const cookie = await adminCookie(app);
    const dash = await request(app)
      .get("/api/v1/admin/pools/dashboard")
      .set("Cookie", cookie)
      .expect(200);
    expect(dash.body.stats.totalCredited).toBe(5000);
    const detail = await request(app)
      .get(`/api/v1/admin/pools/${poolId}`)
      .set("Cookie", cookie)
      .expect(200);
    expect(detail.body.stats.totalCredited).toBe(5000);
    // The rejected row is still listed for the admin.
    expect(detail.body.transactions).toHaveLength(2);
  });

  it("the list keeps rejected rows and populates rejectedBy", async () => {
    const tx = await addTx(alice);
    await review(bob, tx._id, "reject", { remark: "no" }).expect(200);
    const res = await request(app)
      .get(`/api/v1/pools/tx/${poolId}`)
      .set(auth(carol.accessToken))
      .expect(200);
    expect(res.body.poolTxns).toHaveLength(1);
    expect(res.body.poolTxns[0].status).toBe("rejected");
    expect(res.body.poolTxns[0].rejectedBy.name).toBe("Bob");
  });

  it("the list is 404 for a non-member", async () => {
    await request(app)
      .get(`/api/v1/pools/tx/${poolId}`)
      .set(auth(outsider.accessToken))
      .expect(404);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe("pool lastTransaction preview", () => {
  it("skips a rejected entry and falls back to the previous one", async () => {
    const older = new Date(Date.now() - 86_400_000).toISOString();
    await addTx(alice, 1111, "credit", older);
    const latest = await addTx(bob, 2222);
    await review(alice, latest._id, "reject").expect(200);
    const pool: any = await Pool.findById(poolId).lean();
    expect(pool.lastTransaction.amount).toBe(1111);
  });

  it("follows an edit of the newest entry", async () => {
    const tx = await addTx(alice, 1000);
    await edit(alice, tx._id, { amount: 1500 }).expect(200);
    const pool: any = await Pool.findById(poolId).lean();
    expect(pool.lastTransaction.amount).toBe(1500);
  });

  it("is unset after the only entry is deleted", async () => {
    const tx = await addTx(alice, 1000);
    await del(alice, tx._id).expect(200);
    const pool: any = await Pool.findById(poolId).lean();
    expect(pool.lastTransaction?.amount).toBeUndefined();
  });
});
