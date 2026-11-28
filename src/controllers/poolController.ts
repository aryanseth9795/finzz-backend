import { NextFunction, Request, Response } from "express";
import TryCatch from "../utils/TryCatch.js";
import { Pool } from "../models/poolModel.js";
import {
  PoolTx,
  poolTxStatus,
  NOT_REJECTED,
  STILL_PENDING,
  type PoolTxStatus,
} from "../models/poolTxModel.js";
import { User } from "../models/userModel.js";
import ErrorHandler from "../middlewares/Errorhandler.js";
import {
  sendPushNotification,
  sendBulkPushNotifications,
} from "../services/notificationService.js";
import { decodeCursor, cursorFilter, encodeCursor } from "../utils/cursor.js";
import { monthRangeUtc, parseTzOffset } from "../utils/dates.js";
import mongoose from "mongoose";

// ========================
// Pool CRUD Operations
// ========================

// Create pool
export const createPool = TryCatch(
  async (req: Request, res: Response, next: NextFunction) => {
    const { name, description, rules } = req.body;
    const userId = req.user.id;

    const pool = await Pool.create({
      name,
      description,
      rules,
      admin: userId,
      members: [userId], // Creator is the first member
      status: "active",
    });

    return res.status(201).json({
      success: true,
      message: "Pool created successfully",
      pool,
    });
  },
);

// Get all pools for the current user
export const getMyPools = TryCatch(
  async (req: Request, res: Response, next: NextFunction) => {
    const userId = req.user.id;

    const pools = await Pool.find({ members: userId })
      .populate("members", "name avatar phone")
      .populate("admin", "name avatar")
      .sort({ "lastTransaction.date": -1 })
      .lean();

    return res.status(200).json({
      success: true,
      pools,
    });
  },
);

// Get pool by ID
export const getPoolById = TryCatch(
  async (req: Request, res: Response, next: NextFunction) => {
    const { poolId } = req.params;
    const userId = req.user.id;

    const pool = await Pool.findById(poolId)
      .populate("members", "name avatar phone")
      .populate("admin", "name avatar")
      .lean();

    if (!pool) {
      return next(new ErrorHandler("Pool not found", 404));
    }

    // Check membership
    const isMember = (pool as any).members.some(
      (member: any) => member._id.toString() === userId,
    );

    if (!isMember) {
      return next(new ErrorHandler("You are not a member of this pool", 403));
    }

    return res.status(200).json({
      success: true,
      pool,
    });
  },
);

// Update pool (admin only)
export const updatePool = TryCatch(
  async (req: Request, res: Response, next: NextFunction) => {
    const { poolId } = req.params;
    const { name, description, rules, image } = req.body;
    const userId = req.user.id;

    const pool = await Pool.findById(poolId);

    if (!pool) {
      return next(new ErrorHandler("Pool not found", 404));
    }

    // Check admin
    if (pool.admin.toString() !== userId) {
      return next(
        new ErrorHandler("Only the admin can update pool details", 403),
      );
    }

    // Update fields
    if (name !== undefined) pool.name = name;
    if (description !== undefined) pool.description = description;
    if (rules !== undefined) pool.rules = rules;
    if (image !== undefined) pool.image = image;

    await pool.save();

    return res.status(200).json({
      success: true,
      message: "Pool updated successfully",
      pool,
    });
  },
);

// Delete pool (admin only)
export const deletePool = TryCatch(
  async (req: Request, res: Response, next: NextFunction) => {
    const { poolId } = req.params;
    const userId = req.user.id;

    const pool = await Pool.findById(poolId);

    if (!pool) {
      return next(new ErrorHandler("Pool not found", 404));
    }

    // Check admin
    if (pool.admin.toString() !== userId) {
      return next(new ErrorHandler("Only the admin can delete the pool", 403));
    }

    // Delete all pool transactions
    await PoolTx.deleteMany({ poolId });

    // Delete pool
    await Pool.findByIdAndDelete(poolId);

    return res.status(200).json({
      success: true,
      message: "Pool and all transactions deleted successfully",
    });
  },
);

// ========================
// Membership Management
// ========================

// Add member (admin only)
export const addMember = TryCatch(
  async (req: Request, res: Response, next: NextFunction) => {
    const { poolId } = req.params;
    const { userId: newMemberId } = req.body;
    const adminId = req.user.id;

    const pool = await Pool.findById(poolId);

    if (!pool) {
      return next(new ErrorHandler("Pool not found", 404));
    }

    // Check admin
    if (pool.admin.toString() !== adminId) {
      return next(new ErrorHandler("Only the admin can add members", 403));
    }

    // Check if user exists
    const newMember = await User.findById(newMemberId);
    if (!newMember) {
      return next(new ErrorHandler("User not found", 404));
    }

    // Check if already a member
    const alreadyMember = pool.members.some(
      (member: any) => member.toString() === newMemberId,
    );

    if (alreadyMember) {
      return next(new ErrorHandler("User is already a member", 400));
    }

    // Add member
    pool.members.push(new mongoose.Types.ObjectId(newMemberId));
    await pool.save();

    // Send push notification to added member
    const adminUser = await User.findById(adminId).select("name").lean();
    await sendPushNotification(
      newMemberId,
      "Pool Invite",
      `${(adminUser as any)?.name} added you to ${(pool as any).name}`,
      {
        type: "pool_member_added",
        senderId: adminId,
        poolId: poolId,
      },
    );

    return res.status(200).json({
      success: true,
      message: "Member added successfully",
      pool,
    });
  },
);

// Remove member (admin only)
export const removeMember = TryCatch(
  async (req: Request, res: Response, next: NextFunction) => {
    const { poolId } = req.params;
    const { userId: memberToRemove } = req.body;
    const adminId = req.user.id;

    const pool = await Pool.findById(poolId);

    if (!pool) {
      return next(new ErrorHandler("Pool not found", 404));
    }

    // Check admin
    if (pool.admin.toString() !== adminId) {
      return next(new ErrorHandler("Only the admin can remove members", 403));
    }

    // Cannot remove self (admin)
    if (memberToRemove === adminId) {
      return next(
        new ErrorHandler(
          "Admin cannot remove themselves. Use leave pool instead",
          400,
        ),
      );
    }

    // Check if member exists in pool
    const isMember = pool.members.some(
      (member: any) => member.toString() === memberToRemove,
    );

    if (!isMember) {
      return next(new ErrorHandler("User is not a member of this pool", 400));
    }

    // Remove member
    pool.members = pool.members.filter(
      (member: any) => member.toString() !== memberToRemove,
    );
    await pool.save();

    // Send push notification to removed member
    const adminUser = await User.findById(adminId).select("name").lean();
    await sendPushNotification(
      memberToRemove,
      "Pool Update",
      `${(adminUser as any)?.name} removed you from ${(pool as any).name}`,
      {
        type: "pool_member_removed",
        senderId: adminId,
        poolId: poolId,
      },
    );

    return res.status(200).json({
      success: true,
      message: "Member removed successfully",
      pool,
    });
  },
);

// Leave pool
export const leavePool = TryCatch(
  async (req: Request, res: Response, next: NextFunction) => {
    const { poolId } = req.params;
    const userId = req.user.id;

    const pool = await Pool.findById(poolId);

    if (!pool) {
      return next(new ErrorHandler("Pool not found", 404));
    }

    // Check if member
    const isMember = pool.members.some(
      (member: any) => member.toString() === userId,
    );

    if (!isMember) {
      return next(new ErrorHandler("You are not a member of this pool", 400));
    }

    // If admin is leaving
    if (pool.admin.toString() === userId) {
      // Transfer admin to next member or delete if last member
      const otherMembers = pool.members.filter(
        (member: any) => member.toString() !== userId,
      );

      if (otherMembers.length === 0) {
        // Last member, delete pool
        await PoolTx.deleteMany({ poolId });
        await Pool.findByIdAndDelete(poolId);

        return res.status(200).json({
          success: true,
          message: "Pool deleted (you were the last member)",
        });
      } else {
        // Transfer admin to first remaining member
        pool.admin = otherMembers[0];
        pool.members = otherMembers;
        await pool.save();

        return res.status(200).json({
          success: true,
          message: "You left the pool. Admin transferred to another member",
        });
      }
    }

    // Regular member leaving
    pool.members = pool.members.filter(
      (member: any) => member.toString() !== userId,
    );
    await pool.save();

    return res.status(200).json({
      success: true,
      message: "You left the pool successfully",
    });
  },
);

// ========================
// Pool Status Management
// ========================

// Close pool (admin only)
export const closePool = TryCatch(
  async (req: Request, res: Response, next: NextFunction) => {
    const { poolId } = req.params;
    const userId = req.user.id;

    const pool = await Pool.findById(poolId);

    if (!pool) {
      return next(new ErrorHandler("Pool not found", 404));
    }

    // Check admin
    if (pool.admin.toString() !== userId) {
      return next(new ErrorHandler("Only the admin can close the pool", 403));
    }

    if (pool.status === "closed") {
      return next(new ErrorHandler("Pool is already closed", 400));
    }

    pool.status = "closed";
    await pool.save();

    return res.status(200).json({
      success: true,
      message: "Pool closed successfully",
      pool,
    });
  },
);

// Reopen pool (admin only)
export const reopenPool = TryCatch(
  async (req: Request, res: Response, next: NextFunction) => {
    const { poolId } = req.params;
    const userId = req.user.id;

    const pool = await Pool.findById(poolId);

    if (!pool) {
      return next(new ErrorHandler("Pool not found", 404));
    }

    // Check admin
    if (pool.admin.toString() !== userId) {
      return next(new ErrorHandler("Only the admin can reopen the pool", 403));
    }

    if (pool.status === "active") {
      return next(new ErrorHandler("Pool is already active", 400));
    }

    pool.status = "active";
    await pool.save();

    return res.status(200).json({
      success: true,
      message: "Pool reopened successfully",
      pool,
    });
  },
);

// ========================
// Pool Transactions
// ========================

// Add pool transaction
export const addPoolTx = TryCatch(
  async (req: Request, res: Response, next: NextFunction) => {
    const { poolId, amount, type, date, remarks } = req.body;
    const userId = req.user.id;

    const pool = await Pool.findById(poolId);

    if (!pool) {
      return next(new ErrorHandler("Pool not found", 404));
    }

    // Check membership
    const isMember = pool.members.some(
      (member: any) => member.toString() === userId,
    );

    if (!isMember) {
      return next(
        new ErrorHandler("Only pool members can add transactions", 403),
      );
    }

    // Check if pool is closed
    if (pool.status === "closed") {
      return next(
        new ErrorHandler("Cannot add transactions to a closed pool", 400),
      );
    }

    // Create transaction
    const poolTx = await PoolTx.create({
      poolId,
      amount,
      type,
      date,
      remarks,
      addedBy: userId,
      verified: false,
    });

    // Update pool's lastTransaction
    await Pool.findByIdAndUpdate(poolId, {
      lastTransaction: {
        amount,
        date,
        remark: remarks || "",
        addedBy: userId,
      },
    });

    // Send bulk push notifications to all other members
    const otherMembers = pool.members.filter(
      (member: any) => member.toString() !== userId,
    );

    const senderName = await User.findById(userId).select("name").lean();

    const notifications = otherMembers.map((memberId: any) => ({
      userId: memberId.toString(),
      title: `Pool: ${pool.name}`,
      body: `${(senderName as any)?.name} added ₹${amount} (${type})`,
      data: {
        type: "pool_tx_added",
        senderId: userId,
        poolId,
        txnId: poolTx._id.toString(),
      },
    }));

    if (notifications.length > 0) {
      await sendBulkPushNotifications(notifications);
    }

    return res.status(201).json({
      success: true,
      message: "Transaction added successfully",
      poolTx,
    });
  },
);

// ------------------------------------------------------------------------
// Entry helpers (T-029)
// ------------------------------------------------------------------------

const TX_PEOPLE = "name avatar";

/** The entry with every person reference the App shows, or null. */
const loadPopulatedTx = (txnId: unknown) =>
  PoolTx.findById(txnId)
    .populate("addedBy", TX_PEOPLE)
    .populate("verifiedBy", TX_PEOPLE)
    .populate("rejectedBy", TX_PEOPLE)
    .lean<any>();

/**
 * The pool, only when `userId` is a current member. A non-member (including a
 * member who left) gets the same 404 as a missing pool, so the API never
 * confirms that a pool or entry exists to someone outside it.
 */
const loadMemberPool = async (poolId: unknown, userId: string) => {
  const pool = await Pool.findById(poolId);
  if (!pool) return null;
  const isMember = pool.members.some(
    (member: any) => member.toString() === userId,
  );
  return isMember ? pool : null;
};

/**
 * Point the pool list preview at the newest entry that still counts: a
 * rejected entry is not the pool's "last transaction". One indexed `findOne`;
 * idempotent, so a lost race just recomputes the same answer.
 */
const syncPoolLastTransaction = async (poolId: unknown) => {
  const latest = await PoolTx.findOne({ poolId, ...NOT_REJECTED })
    .sort({ date: -1, _id: -1 })
    .lean<any>();
  if (latest) {
    await Pool.findByIdAndUpdate(poolId, {
      lastTransaction: {
        amount: latest.amount,
        date: latest.date,
        remark: latest.remarks || "",
        addedBy: latest.addedBy,
      },
    });
  } else {
    await Pool.findByIdAndUpdate(poolId, { $unset: { lastTransaction: "" } });
  }
};

/** Filter for "still in the state I read it in", for old and new docs. */
const stateFilter = (status: PoolTxStatus) =>
  status === "pending" ? STILL_PENDING : { status };

const CLOSED_MESSAGE = "This pool is closed. Entries can't be changed.";

// Get pool transactions with pagination
export const getPoolTxns = TryCatch(
  async (req: Request, res: Response, next: NextFunction) => {
    const { poolId } = req.params;
    const cursor = req.query.cursor as string | undefined;
    const limit = parseInt(req.query.limit as string) || 20;
    const year = req.query.year
      ? parseInt(req.query.year as string)
      : undefined;
    const month = req.query.month
      ? parseInt(req.query.month as string)
      : undefined;
    const userId = req.user.id;
    const tzOffset = parseTzOffset(req.query.tzOffsetMinutes);

    // Verify membership (404 for non-members, per the access rule)
    const pool = await loadMemberPool(poolId, userId);
    if (!pool) {
      return next(new ErrorHandler("Pool not found", 404));
    }

    // Build query
    const query: any = { poolId };

    /**
     * Month range in the user's calendar frame, and a half-open interval.
     *
     * The previous `new Date(year, month, 0, 23, 59, 59)` end bound had two
     * defects: it used server-local time, and `23:59:59` excludes the final
     * 999 milliseconds of the day — a transaction stamped at 23:59:59.500 on
     * the last of the month silently vanished from that month's list.
     */
    if (year !== undefined && month !== undefined) {
      const { start, end } = monthRangeUtc(year, month, tzOffset);
      query.date = { $gte: start, $lt: end };
    }

    // Compound keyset cursor, kept separate from the range filter so the two
    // cannot overwrite each other's `date` constraint (they previously did).
    const pageFilter = cursorFilter(decodeCursor(cursor));
    const finalQuery =
      Object.keys(pageFilter).length > 0 ? { $and: [query, pageFilter] } : query;

    // Fetch with pagination
    const poolTxns = await PoolTx.find(finalQuery)
      // `_id` added to the sort: without it the tie-break in the cursor has no
      // stable ordering to reference, and same-day rows were dropped.
      .sort({ date: -1, _id: -1 })
      .limit(limit + 1)
      .populate("addedBy", TX_PEOPLE)
      .populate("verifiedBy", TX_PEOPLE)
      .populate("rejectedBy", TX_PEOPLE)
      .lean();

    const hasMore = poolTxns.length > limit;
    if (hasMore) poolTxns.pop();

    const last = poolTxns[poolTxns.length - 1];
    const nextCursor =
      hasMore && last ? encodeCursor(last.date, last._id) : null;

    return res.status(200).json({
      success: true,
      poolTxns,
      nextCursor,
      hasMore,
    });
  },
);

/**
 * Edit a pool entry (the adder only, while it is pending or rejected).
 *
 * Mirrors the friend ledger's `editTxn`: editing a rejected entry resubmits it
 * (back to pending, the reject cleared); `editedAt` and `editCount` record the
 * edit; only the fields the client sent are written; one guarded
 * `findOneAndUpdate` so a verify that lands first makes the edit match nothing
 * (409) instead of changing a verified amount; `expectedUpdatedAt` → 409 when
 * the entry changed since the client read it.
 *
 * There is no "current month only" rule: pools have no monthly close, and a
 * trip that crosses a month end must stay fixable (T-029 D2).
 */
export const editPoolTx = TryCatch(
  async (req: Request, res: Response, next: NextFunction) => {
    const { txnId } = req.params;
    const userId = req.user.id;
    const { amount, type, date, remarks, expectedUpdatedAt } = req.body;

    const poolTx = await PoolTx.findById(txnId).lean<any>();
    if (!poolTx) {
      return next(new ErrorHandler("Transaction not found", 404));
    }

    const pool = await loadMemberPool(poolTx.poolId, userId);
    if (!pool) {
      return next(new ErrorHandler("Transaction not found", 404));
    }
    if (pool.status === "closed") {
      return next(new ErrorHandler(CLOSED_MESSAGE, 400));
    }

    if (poolTx.addedBy.toString() !== userId) {
      return next(
        new ErrorHandler("You can only edit transactions you added", 403),
      );
    }

    const oldStatus = poolTxStatus(poolTx);
    if (oldStatus === "verified") {
      // The latest entry rides along so a phone showing it as pending can
      // refresh the row instead of offering Edit again.
      return res.status(403).json({
        success: false,
        message: "This entry was verified, so it can't be edited.",
        poolTx: await loadPopulatedTx(txnId),
      });
    }

    const filter: Record<string, unknown> = {
      _id: poolTx._id,
      addedBy: userId,
      ...stateFilter(oldStatus),
    };
    if (expectedUpdatedAt !== undefined) {
      filter.updatedAt = new Date(expectedUpdatedAt);
    }

    const $set: Record<string, unknown> = {
      editedAt: new Date(),
      status: "pending",
      verified: false,
    };
    if (amount !== undefined) $set.amount = amount;
    if (type !== undefined) $set.type = type;
    if (date !== undefined) $set.date = new Date(date);
    if (remarks !== undefined) $set.remarks = remarks;

    const updated = await PoolTx.findOneAndUpdate(
      filter,
      {
        $set,
        $inc: { editCount: 1 },
        $unset: {
          rejectedBy: "",
          rejectedAt: "",
          rejectionRemark: "",
          verifiedBy: "",
          verifiedAt: "",
        },
      },
      { new: true },
    ).lean();

    if (!updated) {
      // The filter matched nothing: find out why.
      const latest = await loadPopulatedTx(txnId);
      if (!latest) {
        return next(new ErrorHandler("Transaction not found", 404));
      }
      return res.status(409).json({
        success: false,
        message:
          poolTxStatus(latest) === "verified"
            ? "This entry was just verified, so it can't be edited."
            : "This entry was changed. Please check it again.",
        poolTx: latest,
      });
    }

    await syncPoolLastTransaction(poolTx.poolId);

    return res.status(200).json({
      success: true,
      message: "Transaction updated successfully",
      poolTx: await loadPopulatedTx(txnId),
    });
  },
);

/**
 * Delete a pool entry (the adder only, while it is pending or rejected; T-029
 * D3). The delete itself is guarded on that state, so a verify that lands
 * between the read and the delete leaves the entry in place (409).
 */
export const deletePoolTx = TryCatch(
  async (req: Request, res: Response, next: NextFunction) => {
    const { txnId } = req.params;
    const userId = req.user.id;

    const poolTx = await PoolTx.findById(txnId).lean<any>();
    if (!poolTx) {
      return next(new ErrorHandler("Transaction not found", 404));
    }

    const pool = await loadMemberPool(poolTx.poolId, userId);
    if (!pool) {
      return next(new ErrorHandler("Transaction not found", 404));
    }
    if (pool.status === "closed") {
      return next(new ErrorHandler(CLOSED_MESSAGE, 400));
    }

    if (poolTx.addedBy.toString() !== userId) {
      return next(
        new ErrorHandler("You can only delete transactions you added", 403),
      );
    }

    if (poolTxStatus(poolTx) === "verified") {
      return res.status(403).json({
        success: false,
        message: "This entry was verified, so it can't be deleted.",
        poolTx: await loadPopulatedTx(txnId),
      });
    }

    const deleted = await PoolTx.findOneAndDelete({
      _id: poolTx._id,
      addedBy: userId,
      verified: false,
      status: { $in: ["pending", "rejected", null] },
    }).lean();

    if (!deleted) {
      const latest = await loadPopulatedTx(txnId);
      if (!latest) {
        return next(new ErrorHandler("Transaction not found", 404));
      }
      return res.status(409).json({
        success: false,
        message: "This entry was just verified, so it can't be deleted.",
        poolTx: latest,
      });
    }

    await syncPoolLastTransaction(poolTx.poolId);

    return res.status(200).json({
      success: true,
      message: "Transaction deleted successfully",
    });
  },
);

/**
 * Verify or reject a pool entry (`POST /tx/review`; `POST /tx/verify` is the
 * same handler with no `action`, for builds older than T-029).
 *
 * Mirrors the friend ledger's `reviewTxn`: any current member except the adder;
 * one guarded `findOneAndUpdate` on "still pending, not mine" so two racing
 * reviews can't both win (and only one push is sent); `expectedUpdatedAt` →
 * 409 when the adder edited the entry after the reviewer saw it. An old build
 * sends no `expectedUpdatedAt`, so it may verify only a never-edited entry.
 */
export const reviewPoolTx = TryCatch(
  async (req: Request, res: Response, next: NextFunction) => {
    const { txnId, expectedUpdatedAt } = req.body;
    const action: "verify" | "reject" =
      req.body.action === "reject" ? "reject" : "verify";
    const remark: string = (req.body.remark ?? "").trim();
    const userId = req.user.id;

    const poolTx = await PoolTx.findById(txnId).lean<any>();
    if (!poolTx) {
      return next(new ErrorHandler("Transaction not found", 404));
    }

    const pool = await loadMemberPool(poolTx.poolId, userId);
    if (!pool) {
      return next(new ErrorHandler("Transaction not found", 404));
    }
    if (pool.status === "closed") {
      return next(new ErrorHandler(CLOSED_MESSAGE, 400));
    }

    if (poolTx.addedBy.toString() === userId) {
      return next(
        new ErrorHandler(`You can't ${action} your own entry`, 403),
      );
    }

    if (poolTxStatus(poolTx) !== "pending") {
      return res.status(400).json({
        success: false,
        message: "This entry was already reviewed",
        poolTx: await loadPopulatedTx(txnId),
      });
    }

    const filter: Record<string, unknown> = {
      _id: poolTx._id,
      addedBy: { $ne: userId },
      ...STILL_PENDING,
    };
    if (expectedUpdatedAt !== undefined) {
      filter.updatedAt = new Date(expectedUpdatedAt);
    } else if (action === "verify") {
      if (poolTx.editedAt) {
        return res.status(409).json({
          success: false,
          message:
            "This entry was edited. Please refresh (or update the app) and check it again.",
          poolTx: await loadPopulatedTx(txnId),
        });
      }
      // Also covers an edit that lands after the read above.
      filter.editedAt = null;
    }

    const now = new Date();
    const update =
      action === "verify"
        ? {
            $set: {
              status: "verified",
              verified: true,
              verifiedBy: userId,
              verifiedAt: now,
            },
          }
        : {
            $set: {
              status: "rejected",
              verified: false,
              rejectedBy: userId,
              rejectedAt: now,
              rejectionRemark: remark,
            },
            $unset: { verifiedBy: "", verifiedAt: "" },
          };

    const updated = await PoolTx.findOneAndUpdate(filter, update, {
      new: true,
    }).lean();

    if (!updated) {
      const latest = await loadPopulatedTx(txnId);
      if (!latest) {
        return next(new ErrorHandler("Transaction not found", 404));
      }
      if (poolTxStatus(latest) !== "pending") {
        return res.status(400).json({
          success: false,
          message: "This entry was already reviewed",
          poolTx: latest,
        });
      }
      return res.status(409).json({
        success: false,
        message: "This entry was changed. Please check it again.",
        poolTx: latest,
      });
    }

    if (action === "reject") {
      await syncPoolLastTransaction(poolTx.poolId);
    }

    const reviewerName =
      ((await User.findById(userId).select("name").lean()) as any)?.name ??
      "Someone";
    const amountText = `₹${(updated as any).amount}`;
    await sendPushNotification(
      poolTx.addedBy.toString(),
      `Pool: ${pool.name}`,
      action === "verify"
        ? `${reviewerName} verified your ${amountText} entry`
        : remark
          ? `${reviewerName} rejected your ${amountText} entry — "${remark}"`
          : `${reviewerName} rejected your ${amountText} entry`,
      {
        type: action === "verify" ? "pool_tx_verified" : "pool_tx_rejected",
        senderId: userId,
        poolId: poolTx.poolId.toString(),
        txnId: String(txnId),
      },
    );

    return res.status(200).json({
      success: true,
      message:
        action === "verify"
          ? "Transaction verified successfully"
          : "Transaction rejected",
      poolTx: await loadPopulatedTx(txnId),
    });
  },
);

// Get pool statistics
export const getPoolStats = TryCatch(
  async (req: Request, res: Response, next: NextFunction) => {
    const { poolId } = req.params;
    const userId = req.user.id;

    const pool = await Pool.findById(poolId).populate("members", "name").lean();

    if (!pool) {
      return next(new ErrorHandler("Pool not found", 404));
    }

    // Check membership
    const isMember = (pool as any).members.some(
      (member: any) => member._id.toString() === userId,
    );

    if (!isMember) {
      return next(new ErrorHandler("Access denied", 403));
    }

    /**
     * Aggregate in the database instead of in Node.
     *
     * Before: every transaction in the pool was loaded with `PoolTx.find()`,
     * then the member loop re-filtered that whole array once per member —
     * O(members × transactions) in application memory, on top of transferring
     * the entire collection over the wire for a handful of totals.
     *
     * One `$group` on the compound key does the same work over the existing
     * `{ poolId: 1, type: 1 }` index and returns at most (members × 2) rows.
     */
    const grouped = await PoolTx.aggregate<{
      _id: { addedBy: mongoose.Types.ObjectId; type: "credit" | "debit" };
      total: number;
    }>([
      // Rejected entries don't count (T-029); pending ones do, as in the
      // friend ledger. Old docs have no `status` and are counted.
      {
        $match: {
          poolId: new mongoose.Types.ObjectId(poolId),
          ...NOT_REJECTED,
        },
      },
      {
        $group: {
          _id: { addedBy: "$addedBy", type: "$type" },
          total: { $sum: "$amount" },
        },
      },
    ]);

    // Index the aggregate result once, then read it per member in O(1) rather
    // than rescanning the transaction list for each one.
    const byMember = new Map<string, { credited: number; debited: number }>();
    let totalCredited = 0;
    let totalDebited = 0;

    for (const row of grouped) {
      const memberId = String(row._id.addedBy);
      const entry = byMember.get(memberId) ?? { credited: 0, debited: 0 };
      if (row._id.type === "credit") {
        entry.credited += row.total;
        totalCredited += row.total;
      } else {
        entry.debited += row.total;
        totalDebited += row.total;
      }
      byMember.set(memberId, entry);
    }

    const netBalance = totalCredited - totalDebited;

    // Calculate duration
    const createdAt = new Date((pool as any).createdAt);
    const now = new Date();
    const durationDays = Math.floor(
      (now.getTime() - createdAt.getTime()) / (1000 * 60 * 60 * 24),
    );

    // Per-member breakdown
    const memberBreakdown = ((pool as any).members as any[]).map((member) => {
      const entry = byMember.get(String(member._id)) ?? {
        credited: 0,
        debited: 0,
      };
      return {
        userId: member._id,
        name: member.name,
        totalCredited: entry.credited,
        totalDebited: entry.debited,
        net: entry.credited - entry.debited,
      };
    });

    return res.status(200).json({
      success: true,
      stats: {
        totalCredited,
        totalDebited,
        netBalance,
        durationDays,
        memberBreakdown,
      },
    });
  },
);
