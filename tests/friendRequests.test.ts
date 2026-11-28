import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import request from "supertest";
import mongoose from "mongoose";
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
  unfriend,
  auth,
  type TestUser,
} from "./helpers.js";
import { User } from "../src/models/userModel.js";
import { FriendRequest } from "../src/models/friendRequestModel.js";
import { Chat } from "../src/models/chatModel.js";
import { Notification } from "../src/models/notificationModel.js";

/**
 * The friend-request lifecycle (T-035, B1–B6): re-send after a decline or an
 * unfriend, a request back to someone who already asked, cancel, a guarded
 * reject, and 404 (never 403) for requests that are not yours.
 */

beforeAll(async () => {
  await connect();
  await syncIndexes();
});
afterAll(disconnect);

let a: TestUser;
let b: TestUser;
beforeEach(async () => {
  await resetDb();
  clearMailbox();
  a = await registerUser(app, { name: "Asha" });
  b = await registerUser(app, { name: "Rahul" });
});

const send = (from: TestUser, to: string) =>
  request(app)
    .post("/api/v1/friends/request")
    .set(auth(from.accessToken))
    .send({ toUserId: to });

const act = (
  action: "accept" | "reject" | "cancel",
  as: TestUser,
  requestId: string,
) =>
  request(app)
    .post(`/api/v1/friends/${action}`)
    .set(auth(as.accessToken))
    .send({ requestId });

const requests = (as: TestUser, query = "") =>
  request(app)
    .get(`/api/v1/friends/requests${query}`)
    .set(auth(as.accessToken));

const friendsOf = async (u: TestUser) =>
  ((await User.findById(u.id).select("friends").lean()) as any).friends.map(
    String,
  );

describe("POST /friends/request", () => {
  it("send to an unknown user is 404 and creates nothing", async () => {
    const res = await send(a, new mongoose.Types.ObjectId().toString());
    expect(res.status).toBe(404);
    expect(res.body.message).toBe("User not found");
    expect(await FriendRequest.countDocuments()).toBe(0);
  });

  it("201 reply carries the request for the Sent list", async () => {
    const res = await send(a, b.id);
    expect(res.status).toBe(201);
    expect(res.body.success).toBe(true);
    expect(res.body.message).toBe("Friend request sent");
    expect(res.body.request._id).toBeDefined();
    expect(res.body.request.to._id).toBe(b.id);
    expect(res.body.request.to.name).toBe("Rahul");
    expect(res.body.request.to.phone).toBe(b.phone);
    expect(res.body.request.status).toBe("pending");
    expect(res.body.request.createdAt).toBeDefined();
  });

  it("re-send after a decline waits 24 hours", async () => {
    const first = await send(a, b.id).expect(201);
    await act("reject", b, first.body.request._id).expect(200);

    const tooSoon = await send(a, b.id);
    expect(tooSoon.status).toBe(400);
    expect(tooSoon.body.message).toMatch(/again tomorrow/);
    expect(tooSoon.body.message).toBe(
      "You can send Rahul a request again tomorrow",
    );

    await FriendRequest.updateOne(
      { from: a.id, to: b.id },
      { $set: { updatedAt: new Date(Date.now() - 25 * 3600e3) } },
      { timestamps: false },
    );

    await send(a, b.id).expect(201);
    expect(await FriendRequest.countDocuments({ from: a.id, to: b.id })).toBe(1);
    const doc: any = await FriendRequest.findOne({ from: a.id, to: b.id }).lean();
    expect(doc.status).toBe("pending");
  });

  it("re-send after an unfriend works at once", async () => {
    await befriend(app, a, b);
    await unfriend(app, a, b);
    await send(a, b.id).expect(201);
  });

  it("a request back to someone who already asked makes you friends with one chat", async () => {
    await send(a, b.id).expect(201);

    const res = await send(b, a.id);
    expect(res.status).toBe(200);
    expect(res.body.autoAccepted).toBe(true);
    expect(res.body.message).toBe("You are now friends");
    expect(res.body.chatId).toBeDefined();

    expect(await friendsOf(a)).toContain(b.id);
    expect(await friendsOf(b)).toContain(a.id);
    expect(await Chat.countDocuments()).toBe(1);
    expect(await FriendRequest.countDocuments({ status: "pending" })).toBe(0);
  });

  it("crossed requests both end when one is accepted", async () => {
    await send(a, b.id).expect(201);
    const crossed = await FriendRequest.create({
      from: b.id,
      to: a.id,
      status: "pending",
    });

    await act("accept", a, crossed._id.toString()).expect(200);

    expect(await FriendRequest.countDocuments({ status: "pending" })).toBe(0);
    expect(await Chat.countDocuments()).toBe(1);
  });

  it("two sends at once leave one pending request", async () => {
    const results = await Promise.all([send(a, b.id), send(a, b.id)]);
    const statuses = results.map((r) => r.status).sort();
    expect(statuses).toEqual([201, 400]);
    const loser = results.find((r) => r.status === 400)!;
    expect(loser.body.message).toBe("Request already sent");
    expect(await FriendRequest.countDocuments()).toBe(1);
  });

  /**
   * Review I1: A→B and B→A at the same moment. Each passes the "they already
   * asked you" check before the other's insert commits, so without the
   * post-commit re-read both end as pending requests and nobody is a friend.
   * Repeated so the race is actually exercised; `beforeEach` resets per run.
   */
  it.each(Array.from({ length: 8 }, (_, i) => i + 1))(
    "two people adding each other at the same moment become friends (run %i)",
    async () => {
      const results = await Promise.all([send(a, b.id), send(b, a.id)]);

      for (const r of results) {
        expect(r.status).toBeGreaterThanOrEqual(200);
        expect(r.status).toBeLessThan(300);
      }
      expect(results.some((r) => r.body.autoAccepted === true)).toBe(true);

      expect(await friendsOf(a)).toContain(b.id);
      expect(await friendsOf(b)).toContain(a.id);
      expect(await Chat.countDocuments()).toBe(1);
      expect(await FriendRequest.countDocuments({ status: "pending" })).toBe(0);
    },
  );

  it("send, cancel, send again sends no second push", async () => {
    const first = await send(a, b.id).expect(201);
    expect(await Notification.countDocuments({ recipient: b.id })).toBe(1);

    const cancel = await act("cancel", a, first.body.request._id);
    expect(cancel.status).toBe(200);
    const cancelled: any = await FriendRequest.findById(
      first.body.request._id,
    ).lean();
    expect(cancelled.status).toBe("cancelled");

    const again = await send(a, b.id);
    expect(again.status).toBe(201);
    expect(again.body.message).toBe("Friend request sent");
    expect(again.body.request.status).toBe("pending");

    // The request is back in b's list, but b was not pushed a second time.
    const incoming = await requests(b).expect(200);
    expect(incoming.body.incoming).toHaveLength(1);
    expect(await Notification.countDocuments({ recipient: b.id })).toBe(1);
  });
});

describe("POST /friends/cancel", () => {
  it("cancel marks your own pending request cancelled, and only yours", async () => {
    const sent = await send(a, b.id).expect(201);
    const requestId = sent.body.request._id;

    const foreign = await act("cancel", b, requestId);
    expect(foreign.status).toBe(404);
    expect(foreign.body.message).toBe("Friend request not found");

    const own = await act("cancel", a, requestId);
    expect(own.status).toBe(200);
    expect(own.body.message).toBe("Request cancelled");

    // Kept as `cancelled` (review I2), so a quick re-send can stay silent.
    const doc: any = await FriendRequest.findById(requestId).lean();
    expect(doc).not.toBeNull();
    expect(doc.status).toBe("cancelled");

    const incoming = await requests(b).expect(200);
    expect(incoming.body.incoming).toHaveLength(0);
    const sentList = await requests(a).expect(200);
    expect(sentList.body.sent).toHaveLength(0);

    await act("cancel", a, requestId).expect(404);
  });
});

describe("POST /friends/reject and /accept guards", () => {
  it("reject cannot touch an accepted request", async () => {
    await befriend(app, a, b);
    const doc: any = await FriendRequest.findOne({ from: a.id, to: b.id }).lean();

    const res = await act("reject", b, doc._id.toString());
    expect(res.status).toBe(404);
    expect(res.body.message).toBe("Friend request not found");

    const after: any = await FriendRequest.findById(doc._id).lean();
    expect(after.status).toBe("accepted");
  });

  it("accept and reject of someone else's request are 404", async () => {
    const c = await registerUser(app, { name: "Chetan" });
    const sent = await send(a, b.id).expect(201);
    const requestId = sent.body.request._id;

    const accept = await act("accept", c, requestId);
    expect(accept.status).toBe(404);
    expect(accept.body.message).toBe("Friend request not found");

    const reject = await act("reject", c, requestId);
    expect(reject.status).toBe(404);
    expect(reject.body.message).toBe("Friend request not found");

    const doc: any = await FriendRequest.findById(requestId).lean();
    expect(doc.status).toBe("pending");
  });
});

describe("GET /friends/requests", () => {
  it("withFriends adds friend ids, and only when asked", async () => {
    await befriend(app, a, b);

    const withIds = await requests(a, "?withFriends=1").expect(200);
    expect(withIds.body.friendIds).toEqual([b.id]);

    const without = await requests(a).expect(200);
    expect(without.body).not.toHaveProperty("friendIds");

    const zero = await requests(a, "?withFriends=0").expect(200);
    expect(zero.body).not.toHaveProperty("friendIds");
  });

  it("requests from deleted accounts are hidden", async () => {
    await FriendRequest.create({
      from: new mongoose.Types.ObjectId(),
      to: a.id,
    });

    const res = await requests(a).expect(200);
    expect(res.body.incoming).toHaveLength(0);
  });

  it("refuses a bad withFriends value", async () => {
    const res = await requests(a, "?withFriends=yes");
    expect(res.status).toBe(400);
    expect(res.body.message).toBe("Validation error");
  });
});
