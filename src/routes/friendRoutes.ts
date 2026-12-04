import express from "express";
import {
  searchByPhone,
  sendFriendRequest,
  cancelFriendRequest,
  getPendingRequests,
  acceptFriendRequest,
  rejectFriendRequest,
  getFriendsList,
  removeFriend,
} from "../controllers/friendController.js";
import {
  getContactsMarker,
  checkContacts,
} from "../controllers/contactController.js";
import isAuthenticated from "../middlewares/auth.js";
import {
  heavyLimiter,
  contactsLimiter,
  contactsIpLimiter,
} from "../middlewares/rateLimit.js";
import {
  validate,
  checkContactsSchema,
  searchPhoneSchema,
  friendRequestSchema,
  friendRequestActionSchema,
  friendIdParamSchema,
  pendingRequestsSchema,
} from "../middlewares/validation.js";

const router = express.Router();

/**
 * `/search` now validates and is rate limited.
 *
 * It had neither. Without a schema, `{"phone": {"$ne": null}}` reached
 * `User.findOne({ phone })` as an operator query — a full user-table read
 * primitive. Without a limit, it was also a bulk phone-number enumeration
 * endpoint even when used as intended.
 */
router.post(
  "/search",
  isAuthenticated,
  heavyLimiter,
  validate(searchPhoneSchema),
  searchByPhone,
);

/**
 * Contact matching (T-035). Both routes count against the per-user
 * `contactsLimiter`, not the shared per-IP `heavyLimiter`.
 * - `/contacts/marker`: the second the latest signup happened (never an id), so
 *   a phone can tell whether anyone joined since its last check before
 *   uploading any numbers.
 * - `/check-contacts`: up to 500 numbers per call, optionally only against
 *   users from the `since` second on. Also has a generous per-IP ceiling.
 */
router.get(
  "/contacts/marker",
  isAuthenticated,
  contactsLimiter,
  getContactsMarker,
);
router.post(
  "/check-contacts",
  isAuthenticated,
  contactsLimiter,
  contactsIpLimiter,
  validate(checkContactsSchema),
  checkContacts,
);

router.post(
  "/request",
  isAuthenticated,
  validate(friendRequestSchema),
  sendFriendRequest,
);
router.get(
  "/requests",
  isAuthenticated,
  validate(pendingRequestsSchema),
  getPendingRequests,
);
router.post(
  "/cancel",
  isAuthenticated,
  validate(friendRequestActionSchema),
  cancelFriendRequest,
);
router.post(
  "/accept",
  isAuthenticated,
  validate(friendRequestActionSchema),
  acceptFriendRequest,
);
router.post(
  "/reject",
  isAuthenticated,
  validate(friendRequestActionSchema),
  rejectFriendRequest,
);
router.get("/list", isAuthenticated, getFriendsList);
router.delete(
  "/remove/:friendId",
  isAuthenticated,
  validate(friendIdParamSchema),
  removeFriend,
);

export default router;
