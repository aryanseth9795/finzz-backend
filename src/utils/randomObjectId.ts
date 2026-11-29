import { randomBytes } from "node:crypto";
import { Types } from "mongoose";

/**
 * An ObjectId whose first 4 bytes are the creation second and whose last 8
 * bytes are random.
 *
 * The default generator is guessable: after the second comes a 5-byte value
 * that is fixed for the whole server process, then a counter shared by every
 * document the process creates. Anyone who sees a few of their own ids (friend
 * requests, say) learns both, and the contact marker reveals the exact second
 * of the newest signup, so a new user's id could be found in a few dozen
 * tries. Keeping the leading second preserves the marker, `_id` sorting and
 * `createFromTime` queries; the random tail makes the rest unguessable.
 */
export const randomTimeObjectId = (): Types.ObjectId => {
  const buf = Buffer.alloc(12);
  buf.writeUInt32BE(Math.floor(Date.now() / 1000), 0);
  randomBytes(8).copy(buf, 4);
  return new Types.ObjectId(buf);
};
