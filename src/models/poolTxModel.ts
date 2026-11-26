import mongoose, { Document, Schema } from "mongoose";

export type PoolTxStatus = "pending" | "verified" | "rejected";

export interface IPoolTx extends Document {
  poolId: mongoose.Types.ObjectId;
  amount: number;
  type: "credit" | "debit";
  date: Date;
  remarks?: string;
  addedBy: mongoose.Types.ObjectId;
  verified: boolean;
  verifiedBy?: mongoose.Types.ObjectId;
  verifiedAt?: Date;
  /**
   * pending → verified | rejected. Documents written before T-029 have no
   * `status`, only `verified`; read the state with `poolTxStatus`, never the
   * raw field (a hydrated old verified doc gets the "pending" default).
   * `verified` stays in sync so old App builds keep working.
   */
  status: PoolTxStatus;
  rejectedBy?: mongoose.Types.ObjectId;
  rejectedAt?: Date;
  rejectionRemark?: string;
  editedAt?: Date;
  editCount: number;
  createdAt: Date;
  updatedAt: Date;
}

const poolTxSchema = new Schema<IPoolTx>(
  {
    poolId: {
      type: Schema.Types.ObjectId,
      ref: "Pool",
      required: true,
      index: true,
    },
    amount: {
      type: Number,
      required: true,
      min: 0,
    },
    type: {
      type: String,
      enum: ["credit", "debit"],
      required: true,
      index: true,
    },
    date: {
      type: Date,
      required: true,
      index: true,
    },
    remarks: {
      type: String,
      trim: true,
    },
    addedBy: {
      type: Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },
    verified: {
      type: Boolean,
      default: false,
      index: true,
    },
    verifiedBy: {
      type: Schema.Types.ObjectId,
      ref: "User",
    },
    verifiedAt: {
      type: Date,
    },
    status: {
      type: String,
      enum: ["pending", "verified", "rejected"],
      default: "pending",
    },
    rejectedBy: {
      type: Schema.Types.ObjectId,
      ref: "User",
    },
    rejectedAt: {
      type: Date,
    },
    rejectionRemark: {
      type: String,
      trim: true,
      maxlength: 200,
    },
    editedAt: {
      type: Date,
    },
    editCount: {
      type: Number,
      default: 0,
    },
  },
  {
    timestamps: true,
    versionKey: false,
  },
);

// Compound indexes for scalable performance
poolTxSchema.index({ poolId: 1, date: -1 }); // For pagination in pool ledger view
poolTxSchema.index({ poolId: 1, type: 1 }); // For aggregating credits/debits
poolTxSchema.index({ poolId: 1, verified: 1 }); // For filtering unverified txns
poolTxSchema.index({ addedBy: 1, verified: 1 }); // For edit/delete guards
poolTxSchema.index({ poolId: 1, status: 1 }); // Stats leave rejected rows out

/**
 * The real state of a pool entry, for old and new documents alike.
 * `status` decides only when it says verified or rejected: an old document has
 * no `status`, and Mongoose fills in the "pending" default when it hydrates
 * one, so a bare "pending" falls back to the `verified` flag.
 */
export const poolTxStatus = (
  tx: { status?: string | null; verified?: boolean | null } | null | undefined,
): PoolTxStatus => {
  if (!tx) return "pending";
  if (tx.status === "verified" || tx.status === "rejected") return tx.status;
  return tx.verified ? "verified" : "pending";
};

/** Query fragments that work on documents with and without `status`. */
export const NOT_REJECTED = { status: { $ne: "rejected" } } as const;
export const STILL_PENDING = {
  status: { $in: ["pending", null] },
  verified: false,
} as const;

export const PoolTx =
  mongoose.models.PoolTx || mongoose.model<IPoolTx>("PoolTx", poolTxSchema);
