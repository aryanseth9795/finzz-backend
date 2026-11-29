import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import request from "supertest";
import { Types } from "mongoose";
import "./mailbox.js";
import { clearMailbox } from "./mailbox.js";
import app from "../src/app.js";
import {
  connect,
  disconnect,
  resetDb,
  syncIndexes,
  registerUser,
  auth,
} from "./helpers.js";
import { randomTimeObjectId } from "../src/utils/randomObjectId.js";
import { FriendRequest } from "../src/models/friendRequestModel.js";

beforeAll(async () => {
  await connect();
  await syncIndexes();
});
afterAll(disconnect);
beforeEach(async () => {
  await resetDb();
  clearMailbox();
});

const middle = (hex: string) => hex.slice(8, 18);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("unguessable user ids", () => {
  it("random user ids keep the creation second and nothing else from the default generator", () => {
    const processValue = middle(new Types.ObjectId().toHexString());
    const ids = Array.from({ length: 1000 }, () => randomTimeObjectId());
    expect(new Set(ids.map((i) => i.toHexString())).size).toBe(1000);
    for (const id of ids) {
      expect(Math.abs(id.getTimestamp().getTime() - Date.now())).toBeLessThan(
        2000,
      );
      expect(middle(id.toHexString())).not.toBe(processValue);
    }
  });

  it("a registered user's id is not built from the server's shared generator", async () => {
    const u = await registerUser(app);
    const fr = await FriendRequest.create({
      from: new Types.ObjectId(),
      to: new Types.ObjectId(),
    });
    expect(middle(u.id)).not.toBe(middle(String(fr._id)));
    const ts = new Types.ObjectId(u.id).getTimestamp().getTime();
    expect(Math.abs(ts - Date.now())).toBeLessThan(5000);
  });

  it("the contact marker still tracks the newest signup second", async () => {
    const a = await registerUser(app);
    await sleep(1100);
    const b = await registerUser(app);
    const res = await request(app)
      .get("/api/v1/friends/contacts/marker")
      .set(auth(a.accessToken))
      .expect(200);
    expect(res.body.marker).toBe(
      String(Math.floor(new Types.ObjectId(b.id).getTimestamp().getTime() / 1000)),
    );
  });
});
