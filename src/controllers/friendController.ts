import { Request, Response, NextFunction } from "express";
import TryCatch from "../utils/TryCatch.js"; // default export
import { phoneVariants } from "../utils/phone.js";
import { User } from "../models/userModel.js";
import { FriendRequest } from "../models/friendRequestModel.js";
import { Chat, buildPairKey } from "../models/chatModel.js";
import { Note } from "../models/noteModel.js";
import ErrorHandler from "../middlewares/Errorhandler.js";
import { pendingRequestsSchema } from "../middlewares/validation.js";
import { sendPushNotification } from "../services/notificationService.js";
import mongoose from "mongoose";

// Search for a user by phone number
export const searchByPhone = TryCatch(
  async (req: Request, res: Response, next: NextFunction) => {
    const { phone } = req.body;

    /**
     * `phone` is now guaranteed to be a string by `searchPhoneSchema` on the
     * route, and re-checked here as defence in depth.
     *
     * The route previously had no schema, so `express.json()` parsed
     * `{"phone": {"$ne": null}}` into an object and `User.findOne({ phone })`
     * became `User.findOne({ phone: { $ne: null } })` — an operator query that
     * returned an arbitrary user. With `{"$regex": "^"}` an attacker could walk
     * the entire user table, harvesting every name and phone number.
     *
     * The fix is a type check, not escaping: MongoDB's query language treats a
     * nested object as operators, so the vulnerability is "an object arrived
     * where a scalar was expected".
     */
    if (typeof phone !== "string" || !phone.trim()) {
      return next(new ErrorHandler("Phone number is required", 400));
    }

    const user: any = await User.findOne({ phone: { $in: phoneVariants(phone) } })
      .select("_id name phone avatar")
      .lean();

    if (user) {
      return res.status(200).json({
        success: true,
        exists: true,
        user: {
          _id: user._id,
          name: user.name,
          phone: user.phone,
          avatar: user.avatar,
        },
      });
    } else {
      return res.status(200).json({
        success: true,
        exists: false,
        message: "User not on Finzz. Send invite?",
      });
    }
  },
);

/**
 * How long a declined sender waits before asking the same person again
 * (T-035, C2): at most one request push per day to someone who said no.
 */
const REJECT_COOLDOWN_MS = 24 * 60 * 60 * 1000;

const isDuplicateKey = (err: unknown): boolean =>
  (err as { code?: number } | null)?.code === 11000;

/** Thrown by `acceptPendingRequest` when the request was already settled. */
const NOT_PENDING = "Friend request is not pending";

const isNotPending = (err: unknown): boolean =>
  err instanceof ErrorHandler && err.message === NOT_PENDING;

/** The reply whenever a send ends with the pair being friends (B2, I1). */
const nowFriendsBody = (chatId: string | undefined) => ({
  success: true,
  message: "You are now friends",
  autoAccepted: true,
  chatId,
});

/**
 * Accept a pending request and make the pair friends with exactly one chat.
 *
 * Shared by `POST /accept` and by `POST /request` when the other person has
 * already asked (B2) or asked at the same moment (I1). Everything happens in
 * one transaction:
 * - the status change is a guarded `findOneAndUpdate` on `status: "pending"`,
 *   so a retried or concurrent accept cannot run the body twice;
 * - a crossed request the other way (both asked each other) is closed too, so
 *   neither side is left with a stale "pending" row;
 * - chat creation is idempotent.
 *
 * Before T-035 the status update, the two `friends` updates and the chat
 * write were already one transaction (they used to be four independent awaits,
 * which left friendships with no chat — the corruption
 * `scripts/repairMissingChats.ts` was written to clean up — and an
 * unconditional `Chat.create` that minted a second chat when a user retried an
 * accept the client had wrongly reported as failed).
 */
const acceptPendingRequest = async (
  requestId: string,
): Promise<{ chatId: string; fromUser: string; toUser: string }> => {
  let result = { chatId: "", fromUser: "", toUser: "" };

  const session = await mongoose.startSession();
  try {
    await session.withTransaction(async () => {
      const accepted = await FriendRequest.findOneAndUpdate(
        { _id: requestId, status: "pending" },
        { status: "accepted" },
        { new: true, session },
      )
        .select("from to")
        .lean<{ from: mongoose.Types.ObjectId; to: mongoose.Types.ObjectId }>();

      if (!accepted) {
        throw new ErrorHandler(NOT_PENDING, 400);
      }

      const fromUser = accepted.from.toString();
      const toUser = accepted.to.toString();

      await User.updateOne(
        { _id: fromUser },
        { $addToSet: { friends: toUser } },
        { session },
      );
      await User.updateOne(
        { _id: toUser },
        { $addToSet: { friends: fromUser } },
        { session },
      );

      // A crossed request (the accepter had also asked the sender) ends here.
      await FriendRequest.updateMany(
        { from: toUser, to: fromUser, status: "pending" },
        { status: "accepted" },
        { session },
      );

      /**
       * Idempotent chat creation.
       *
       * The obvious `findOneAndUpdate({ members: { $all: [...], $size: 2 } },
       * …, { upsert: true })` does NOT work: with `upsert`, MongoDB derives
       * the new document from the query's equality conditions, and `members`
       * appearing under both `$all` and `$size` is rejected outright with
       * `NotSingleValueField: path 'members' is matched twice`.
       *
       * Upserting on the scalar `pairKey` avoids the inference problem
       * entirely, and its unique index makes a duplicate impossible even if
       * two requests race — the loser gets E11000 and re-reads.
       */
      const pairKey = buildPairKey(fromUser, toUser);

      // Adopt a chat created before `pairKey` existed, so legacy pairs are
      // not duplicated by the new lookup.
      const legacy = await Chat.findOne({
        groupChat: false,
        pairKey: { $exists: false },
        members: { $all: [fromUser, toUser] },
      }).session(session);

      let chatId: string;
      if (legacy && legacy.members.length === 2) {
        legacy.pairKey = pairKey;
        await legacy.save({ session });
        chatId = legacy._id.toString();
      } else {
        const chat = await Chat.findOneAndUpdate(
          { pairKey },
          {
            $setOnInsert: {
              groupChat: false,
              members: [fromUser, toUser],
              pairKey,
            },
          },
          { upsert: true, new: true, session },
        );
        chatId = chat._id.toString();
      }

      // Assigned last, so a retried transaction never leaves a stale value.
      result = { chatId, fromUser, toUser };
    });
  } finally {
    await session.endSession();
  }

  return result;
};

/**
 * Send a friend request (T-035, B1/B2/B4).
 *
 * In order:
 * 1. to yourself → 400;
 * 2. the target does not exist → 404 (no ghost request, no push to nobody);
 * 3. already friends → 400;
 * 4. they already asked you → accept theirs: you are friends now (200,
 *    `autoAccepted`) and they get the "accepted" push;
 * 5. you already asked them → 400;
 * 6. they declined you less than 24 h ago → 400;
 * 7. otherwise replace any old non-pending request of yours (declined,
 *    cancelled, or accepted before an unfriend) with a fresh pending one, so
 *    `createdAt` is now. The unique `{from, to}` index used to turn this into
 *    a permanent "Duplicate field" and you could never re-add that person.
 *    A re-send within 24 h of your own cancel gets no push (review I2);
 * 8. after (7) commits, check again whether they asked you meanwhile: if so,
 *    accept theirs exactly as in (4) (review I1).
 */
export const sendFriendRequest = TryCatch(
  async (req: Request, res: Response, next: NextFunction) => {
    const { toUserId } = req.body;
    const me = req.user.id;

    // (1)
    if (me === toUserId) {
      return next(
        new ErrorHandler("You cannot send friend request to yourself", 400),
      );
    }

    const [currentUser, target] = await Promise.all([
      User.findById(me)
        .select("name friends")
        .lean<{ name: string; friends: mongoose.Types.ObjectId[] }>(),
      User.findById(toUserId).select("_id name phone avatar").lean<{
        _id: mongoose.Types.ObjectId;
        name: string;
        phone: string;
        avatar?: string;
      }>(),
    ]);

    // (2)
    if (!target) {
      return next(new ErrorHandler("User not found", 404));
    }

    // (3)
    if (currentUser?.friends?.some((id) => id.toString() === toUserId)) {
      return next(new ErrorHandler("Already friends", 400));
    }

    // (4)
    const theirs = await FriendRequest.findOne({
      from: toUserId,
      to: me,
      status: "pending",
    })
      .select("_id")
      .lean<{ _id: mongoose.Types.ObjectId }>();

    if (theirs) {
      const { chatId } = await acceptPendingRequest(theirs._id.toString());

      await sendPushNotification(
        toUserId,
        "Friend Request Accepted",
        `${currentUser?.name} accepted your friend request`,
        {
          type: "friend_accepted",
          senderId: me,
          chatId,
        },
      );

      return res.status(200).json(nowFriendsBody(chatId));
    }

    // (5) and (6) read the same doc: the unique index allows one A→B request.
    const mine = await FriendRequest.findOne({ from: me, to: toUserId })
      .select("status updatedAt")
      .lean<{ status: string; updatedAt: Date }>();

    if (mine?.status === "pending") {
      return next(new ErrorHandler("Request already sent", 400));
    }

    if (
      mine?.status === "rejected" &&
      Date.now() - new Date(mine.updatedAt).getTime() < REJECT_COOLDOWN_MS
    ) {
      return next(
        new ErrorHandler(
          `You can send ${target.name} a request again tomorrow`,
          400,
        ),
      );
    }

    /**
     * (7) A re-send soon after your own cancel is created silently.
     *
     * Each send pushes "X wants to be your friend" and writes a feed row, and
     * cancel used to delete the request, so a send → cancel loop pushed the
     * same person every time (review I2). A cancel → re-send loop must not
     * become a push-spam loop. The request is still created, so the receiver
     * still sees it in their list; only the second push is skipped. Measured
     * from the cancel, so it is at most one push per day, like a decline (C2).
     */
    const quiet =
      mine?.status === "cancelled" &&
      Date.now() - new Date(mine.updatedAt).getTime() < REJECT_COOLDOWN_MS;

    let created: { _id: mongoose.Types.ObjectId; createdAt: Date } | undefined;
    const session = await mongoose.startSession();
    try {
      await session.withTransaction(async () => {
        await FriendRequest.deleteOne(
          { from: me, to: toUserId, status: { $ne: "pending" } },
          { session },
        );
        const [doc] = await FriendRequest.create(
          [{ from: me, to: toUserId, status: "pending" }],
          { session },
        );
        created = { _id: doc._id, createdAt: doc.createdAt };
      });
    } catch (err) {
      /**
       * Two sends at once: both pass the pending check above. The loser's
       * transaction hits a WriteConflict and is retried by `withTransaction`;
       * once the winner commits, its insert meets the unique `{from, to}`
       * index. That is the same answer as step (5), never a 500.
       */
      if (isDuplicateKey(err)) {
        return next(new ErrorHandler("Request already sent", 400));
      }
      throw err;
    } finally {
      await session.endSession();
    }

    /**
     * (8) Crossed sends (review I1).
     *
     * A→B and B→A at the same moment both pass (4): neither sees the other's
     * insert before it commits, and the two inserts are different `{from, to}`
     * keys, so there is no write conflict and both commit. Re-reading after the
     * commit closes that gap: whichever side commits second is sure to see the
     * first one's request.
     *
     * If both sides see each other, both try to accept. The guarded update in
     * `acceptPendingRequest` lets exactly one win; the other throws
     * NOT_PENDING. The winner also closed this sender's crossed request (its
     * `updateMany` on the reverse pending doc), so the loser answers the same
     * "now friends" with the same chat, and no second push.
     */
    const crossed = await FriendRequest.findOne({
      from: toUserId,
      to: me,
      status: "pending",
    })
      .select("_id")
      .lean<{ _id: mongoose.Types.ObjectId }>();

    if (crossed) {
      try {
        const { chatId } = await acceptPendingRequest(crossed._id.toString());

        await sendPushNotification(
          toUserId,
          "Friend Request Accepted",
          `${currentUser?.name} accepted your friend request`,
          {
            type: "friend_accepted",
            senderId: me,
            chatId,
          },
        );

        return res.status(200).json(nowFriendsBody(chatId));
      } catch (err) {
        if (!isNotPending(err)) throw err;

        // Checked, not assumed: if ours is still pending, theirs was withdrawn
        // rather than accepted, and this is an ordinary send after all.
        const own = await FriendRequest.findById(created!._id)
          .select("status")
          .lean<{ status: string }>();

        if (own?.status === "accepted") {
          const chat = await Chat.findOne({
            pairKey: buildPairKey(me, toUserId),
          })
            .select("_id")
            .lean<{ _id: mongoose.Types.ObjectId }>();

          return res.status(200).json(nowFriendsBody(chat?._id.toString()));
        }
      }
    }

    if (!quiet) {
      await sendPushNotification(
        toUserId,
        "Friend Request",
        `${currentUser?.name} wants to be your friend`,
        {
          type: "friend_request",
          senderId: me,
        },
      );
    }

    // The request itself, so the App adds it to Sent without a refetch.
    return res.status(201).json({
      success: true,
      message: "Friend request sent",
      request: {
        _id: created!._id,
        to: {
          _id: target._id,
          name: target.name,
          phone: target.phone,
          avatar: target.avatar,
        },
        status: "pending",
        createdAt: created!.createdAt,
      },
    });
  },
);

/**
 * Pending friend requests, incoming and sent.
 *
 * - Rows whose other user was deleted (populate → null) are dropped, so the
 *   App never renders a request from nobody.
 * - `?withFriends=1` adds `friendIds` (one primary-key read), so the Friends
 *   screen can label every person without a second call. Home calls it
 *   without the flag and pays nothing extra.
 */
export const getPendingRequests = TryCatch(
  async (req: Request, res: Response, next: NextFunction) => {
    const userId = req.user.id;

    // Express 5: `req.query` is a getter that re-parses the URL on every read,
    // so `validate()` cannot write the parsed value back. Parse it again here.
    const { withFriends } = pendingRequestsSchema.shape.query.parse(req.query);

    const [incoming, sent, self] = await Promise.all([
      FriendRequest.find({ to: userId, status: "pending" })
        .populate("from", "name phone avatar")
        .lean<any[]>()
        .limit(50)
        .sort({ createdAt: -1 }),
      FriendRequest.find({ from: userId, status: "pending" })
        .populate("to", "name phone avatar")
        .lean<any[]>()
        .limit(50)
        .sort({ createdAt: -1 }),
      withFriends === "1"
        ? User.findById(userId)
            .select("friends")
            .lean<{ friends: mongoose.Types.ObjectId[] }>()
        : Promise.resolve(null),
    ]);

    const body: Record<string, unknown> = {
      success: true,
      incoming: incoming.filter((r) => r.from != null),
      sent: sent.filter((r) => r.to != null),
    };

    if (withFriends === "1") {
      body.friendIds = (self?.friends ?? []).map((id) => id.toString());
    }

    return res.status(200).json(body);
  },
);

/**
 * Accept a friend request sent to you.
 *
 * Someone else's request (or a missing one) is 404, never 403: a 403 would
 * confirm the id exists (B6).
 */
export const acceptFriendRequest = TryCatch(
  async (req: Request, res: Response, next: NextFunction) => {
    const { requestId } = req.body;
    const userId = req.user.id;

    const friendRequest = await FriendRequest.findById(requestId)
      .select("to")
      .lean<{ to: mongoose.Types.ObjectId }>();

    if (!friendRequest || friendRequest.to.toString() !== userId) {
      return next(new ErrorHandler("Friend request not found", 404));
    }

    const { chatId, fromUser } = await acceptPendingRequest(requestId);

    // Send push notification
    const accepterName = await User.findById(userId)
      .select("name")
      .lean<{ name: string }>();
    await sendPushNotification(
      fromUser,
      "Friend Request Accepted",
      `${accepterName?.name} accepted your friend request`,
      {
        type: "friend_accepted",
        senderId: userId,
        chatId,
      },
    );

    return res.status(200).json({
      success: true,
      message: "Friend request accepted",
      chatId,
    });
  },
);

/**
 * Decline a pending friend request sent to you.
 *
 * Guarded on `status: "pending"`: rejecting used to flip an already accepted
 * request to "rejected" (B5). Not yours, missing or not pending → 404 (B6).
 */
export const rejectFriendRequest = TryCatch(
  async (req: Request, res: Response, next: NextFunction) => {
    const { requestId } = req.body;
    const userId = req.user.id;

    const rejected = await FriendRequest.findOneAndUpdate(
      { _id: requestId, to: userId, status: "pending" },
      { status: "rejected" },
    )
      .select("_id")
      .lean();

    if (!rejected) {
      return next(new ErrorHandler("Friend request not found", 404));
    }

    return res.status(200).json({
      success: true,
      message: "Friend request rejected",
    });
  },
);

// Get friends list
export const getFriendsList = TryCatch(
  async (req: Request, res: Response, next: NextFunction) => {
    const userId = req.user.id;

    const user: any = await User.findById(userId)
      .populate("friends", "name phone avatar")
      .lean();

    return res.status(200).json({
      success: true,
      friends: user?.friends || [],
    });
  },
);

// Remove friend
export const removeFriend = TryCatch(
  async (req: Request, res: Response, next: NextFunction) => {
    const { friendId } = req.params;
    const userId = req.user.id;

    /**
     * Ending a friendship also ends note access between the pair, both ways:
     * notes can only be shared with friends, so a share must not outlive the
     * friendship it was granted on. Person labels are kept — a label is the
     * owner's own filing and grants nothing.
     *
     * One transaction, so a failure cannot leave them unfriended but still
     * reading each other's notes.
     */
    const session = await mongoose.startSession();
    try {
      await session.withTransaction(async () => {
        await User.updateOne(
          { _id: userId },
          { $pull: { friends: friendId } },
          { session },
        );
        await User.updateOne(
          { _id: friendId },
          { $pull: { friends: userId } },
          { session },
        );
        await Note.updateMany(
          { owner: userId, "shares.user": friendId },
          { $pull: { shares: { user: friendId } } },
          { session },
        );
        await Note.updateMany(
          { owner: friendId, "shares.user": userId },
          { $pull: { shares: { user: userId } } },
          { session },
        );
      });
    } finally {
      await session.endSession();
    }

    return res.status(200).json({
      success: true,
      message: "Friend removed successfully",
    });
  },
);

/**
 * Cancel a pending request you sent (T-035, B3). Only your own, only while it
 * is pending; anything else is 404.
 *
 * The doc is marked `cancelled`, not deleted (review I2): deleting it forgot
 * that a push had just gone out, so send → cancel → send pushed "X wants to be
 * your friend" every time. Step (7) of `sendFriendRequest` reads the
 * `cancelled` doc to keep a quick re-send silent, then replaces it.
 * `GET /requests` reads only `pending`, so a cancelled request is in nobody's
 * list.
 */
export const cancelFriendRequest = TryCatch(
  async (req: Request, res: Response, next: NextFunction) => {
    const { requestId } = req.body;
    const userId = req.user.id;

    const cancelled = await FriendRequest.findOneAndUpdate(
      { _id: requestId, from: userId, status: "pending" },
      { status: "cancelled" },
    )
      .select("_id")
      .lean();

    if (!cancelled) {
      return next(new ErrorHandler("Friend request not found", 404));
    }

    return res.status(200).json({
      success: true,
      message: "Request cancelled",
    });
  },
);
