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
  nextPhone,
  auth,
  type TestUser,
} from "./helpers.js";
import { User } from "../src/models/userModel.js";

beforeAll(async () => {
  await connect();
  await syncIndexes();
});
afterAll(disconnect);
beforeEach(async () => {
  await resetDb();
  clearMailbox();
});

const LEGACY_PHONE = "9876500001";

/** A user exactly as legacy accounts exist in production: 10-digit phone. */
const createLegacyUser = () =>
  User.create({
    name: "Legacy",
    phone: LEGACY_PHONE,
    password: "Passw0rd!",
    email: "legacy-contacts@example.test",
    emailVerified: true,
  });

const secondOf = (id: string) =>
  String(
    Math.floor(new mongoose.Types.ObjectId(id).getTimestamp().getTime() / 1000),
  );
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const getMarker = (u: TestUser) =>
  request(app).get("/api/v1/friends/contacts/marker").set(auth(u.accessToken));

const check = (u: TestUser, body: object) =>
  request(app)
    .post("/api/v1/friends/check-contacts")
    .set(auth(u.accessToken))
    .send(body);

describe("contact matching", () => {
  it("marker is the newest user's creation second, not an id", async () => {
    const a = await registerUser(app);
    const b = await registerUser(app);
    const res = await getMarker(a).expect(200);
    expect(res.body.success).toBe(true);
    expect(res.body.marker).toBe(secondOf(b.id));
    expect(res.body.marker).not.toBe(b.id);
  });

  it("the marker can't be used as a user id", async () => {
    const a = await registerUser(app);
    const { marker } = (await getMarker(a).expect(200)).body;
    await request(app)
      .post("/api/v1/friends/request")
      .set(auth(a.accessToken))
      .send({ toUserId: marker })
      .expect(400);
  });

  it("refuses a since that is not a number of seconds", async () => {
    const a = await registerUser(app);
    await check(a, {
      phoneNumbers: [nextPhone()],
      since: "665f1c2e9b1e4a0012345678",
    }).expect(400);
  });

  it("check-contacts responses carry the per-IP ceiling (limit 300)", async () => {
    const a = await registerUser(app);
    const res = await check(a, { phoneNumbers: [nextPhone()] }).expect(200);
    expect(res.headers["ratelimit-limit"]).toBe("300");
  });

  it("finds users in any phone format and never returns the caller", async () => {
    const me = await registerUser(app);
    const bob = await registerUser(app);
    const legacy = await createLegacyUser();
    const res = await check(me, {
      phoneNumbers: [bob.phone, "+919876500001", me.phone, "+919999999999"],
    }).expect(200);
    expect(res.body.registered.map((r: any) => String(r._id)).sort()).toEqual(
      [bob.id, String(legacy._id)].sort(),
    );
    expect(res.body).not.toHaveProperty("unregistered");
    expect(res.body.marker).toBe(secondOf(String(legacy._id)));
  });

  it("since limits matches to users who joined after it", async () => {
    const a = await registerUser(app);
    const b = await registerUser(app);
    const { marker } = (await getMarker(a).expect(200)).body;
    await sleep(1100); // c must land in a later second than the marker
    const c = await registerUser(app);
    // $gte: users from the marker's own second come back too (harmless).
    const same = await check(a, {
      phoneNumbers: [b.phone, c.phone],
      since: marker,
    });
    expect(same.status).toBe(200);
    const ids = same.body.registered.map((r: any) => String(r._id));
    expect(ids).toContain(c.id);
    expect(ids).toContain(b.id);
    // From the next second on, only users at or after it come back.
    const res = await check(a, {
      phoneNumbers: [b.phone, c.phone],
      since: String(Number(marker) + 1),
    }).expect(200);
    expect(res.body.registered.map((r: any) => String(r._id))).toEqual([c.id]);
  });

  it("accepts 500 numbers and refuses 501", async () => {
    const a = await registerUser(app);
    const nums = Array.from({ length: 501 }, () => nextPhone());
    await check(a, { phoneNumbers: nums.slice(0, 500) }).expect(200);
    const res = await check(a, { phoneNumbers: nums }).expect(400);
    expect(res.body.errors[0].message).toBe("Maximum 500 contacts per request");
  });

  it("refuses a number longer than 20 characters", async () => {
    const a = await registerUser(app);
    await check(a, { phoneNumbers: ["1".repeat(21)] }).expect(400);
  });

  it("refuses a malformed since", async () => {
    const a = await registerUser(app);
    await check(a, { phoneNumbers: [nextPhone()], since: "abc" }).expect(400);
  });

  it("limits contact calls per user, not per IP", async () => {
    const a = await registerUser(app);
    const b = await registerUser(app);
    for (let i = 0; i < 60; i++) await getMarker(a).expect(200);
    await getMarker(a).expect(429);
    await getMarker(b).expect(200);
  });
});
