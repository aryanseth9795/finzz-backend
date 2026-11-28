import express from "express";
import isAuthenticated from "../middlewares/auth.js";
import {
  validate,
  createPoolSchema,
  updatePoolSchema,
  addPoolTxSchema,
  poolMemberSchema,
  getPoolTxnsSchema,
  editPoolTxSchema,
  poolTxIdParamSchema,
  verifyPoolTxSchema,
  reviewPoolTxSchema,
} from "../middlewares/validation.js";
import {
  createPool,
  getMyPools,
  getPoolById,
  updatePool,
  deletePool,
  addMember,
  removeMember,
  leavePool,
  closePool,
  reopenPool,
  addPoolTx,
  getPoolTxns,
  editPoolTx,
  deletePoolTx,
  reviewPoolTx,
  getPoolStats,
} from "../controllers/poolController.js";

const router = express.Router();

// ========================
// Pool CRUD
// ========================
router.post("/create", isAuthenticated, validate(createPoolSchema), createPool);
router.get("/my", isAuthenticated, getMyPools);
router.get("/:poolId", isAuthenticated, getPoolById);
router.put("/:poolId", isAuthenticated, validate(updatePoolSchema), updatePool);
router.delete("/:poolId", isAuthenticated, deletePool);

// ========================
// Membership
// ========================
router.post(
  "/:poolId/add-member",
  isAuthenticated,
  validate(poolMemberSchema),
  addMember,
);
router.post(
  "/:poolId/remove-member",
  isAuthenticated,
  validate(poolMemberSchema),
  removeMember,
);
router.post("/:poolId/leave", isAuthenticated, leavePool);

// ========================
// Status
// ========================
router.put("/:poolId/close", isAuthenticated, closePool);
router.put("/:poolId/reopen", isAuthenticated, reopenPool);

// ========================
// Transactions
// ========================
router.post(
  "/tx/create",
  isAuthenticated,
  validate(addPoolTxSchema),
  addPoolTx,
);
router.get(
  "/tx/:poolId",
  isAuthenticated,
  validate(getPoolTxnsSchema),
  getPoolTxns,
);
router.put(
  "/tx/:txnId",
  isAuthenticated,
  validate(editPoolTxSchema),
  editPoolTx,
);
router.delete(
  "/tx/:txnId",
  isAuthenticated,
  validate(poolTxIdParamSchema),
  deletePoolTx,
);
// verify | reject (T-029). `/tx/verify` stays for builds older than T-029.
router.post(
  "/tx/review",
  isAuthenticated,
  validate(reviewPoolTxSchema),
  reviewPoolTx,
);
router.post(
  "/tx/verify",
  isAuthenticated,
  validate(verifyPoolTxSchema),
  reviewPoolTx,
);

// ========================
// Stats
// ========================
router.get("/:poolId/stats", isAuthenticated, getPoolStats);

export default router;
