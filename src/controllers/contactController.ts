import { Request, Response, NextFunction } from "express";
import { Types } from "mongoose";
import TryCatch from "../utils/TryCatch.js";
import { User } from "../models/userModel.js";
import { phoneVariants } from "../utils/phone.js";

/**
 * Contact matching (T-035). Nothing a phone sends here is stored: numbers are
 * matched against accounts and discarded with the request.
 */

/**
 * When the latest signup happened, in whole seconds since the epoch (as a
 * string), or null when there are no users. It says when, never who: it must
 * not carry an account id, which would let anyone look up the newest user.
 */
export const latestUserMarker = async (): Promise<string | null> => {
  const doc = (await User.findOne({}, { _id: 1 })
    .sort({ _id: -1 })
    .lean()) as { _id: unknown } | null;
  return doc
    ? String(Math.floor((doc._id as Types.ObjectId).getTimestamp().getTime() / 1000))
    : null;
};

export const getContactsMarker = TryCatch(
  async (_req: Request, res: Response, _next: NextFunction) => {
    const marker = await latestUserMarker();
    return res.status(200).json({ success: true, marker });
  },
);

export const checkContacts = TryCatch(
  async (req: Request, res: Response, _next: NextFunction) => {
    const me = req.user!.id;
    const { phoneNumbers, since } = req.body as {
      phoneNumbers: unknown[];
      since?: string;
    };

    const safeNumbers = phoneNumbers.filter(
      (n): n is string => typeof n === "string",
    );

    // Read before the user query: a user who registers in between is then
    // newer than the marker, so the next delta check still sees them.
    const marker = await latestUserMarker();

    const registered = await User.find(
      {
        phone: { $in: safeNumbers.flatMap(phoneVariants) },
        _id: {
          $ne: me,
          ...(since
            ? { $gte: Types.ObjectId.createFromTime(Number(since)) }
            : {}),
        },
      },
      { _id: 1, name: 1, phone: 1, avatar: 1 },
    ).lean();

    return res.status(200).json({ success: true, registered, marker });
  },
);
