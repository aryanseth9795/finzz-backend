import { Request, Response, NextFunction } from "express";
import TryCatch from "../utils/TryCatch.js";

/**
 * Contact matching (T-035). Nothing a phone sends here is stored: numbers are
 * matched against accounts and discarded with the request.
 * Filled in by card S1.
 */

export const getContactsMarker = TryCatch(
  async (_req: Request, res: Response, _next: NextFunction) => {
    return res.status(501).json({ success: false, message: "Not implemented" });
  },
);

export const checkContacts = TryCatch(
  async (_req: Request, res: Response, _next: NextFunction) => {
    return res.status(501).json({ success: false, message: "Not implemented" });
  },
);
