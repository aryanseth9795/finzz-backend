// Sender addresses in priority order. aryanseth.in is primary; aryantechie.in
// (expires Dec 2026) is the fallback while the new domain's Resend
// verification may still be pending. Bare addresses, as FROM_EMAIL was.
export const MAIL_SENDERS = [
  "noreply@aryanseth.in",
  "noreply@aryantechie.in",
] as const;

export type SendError = { message: string; name?: string; statusCode?: number | null };

export type SendResult = {
  error: SendError | null;
};

/**
 * Only a problem with the sender itself may switch to the next sender:
 * Resend answers 403 validation_error for an unverified domain, and
 * invalid_from_address for a bad From. Anything else (a network error that
 * may already have been delivered, rate limits shared by both senders, a bad
 * recipient) is returned as is, so nobody gets the same OTP mail twice.
 */
export const isSenderError = (error: SendError | null | undefined): boolean =>
  !!error &&
  (error.name === "invalid_from_address" ||
    (error.name === "validation_error" && error.statusCode === 403));

export const sendWithFallback = async (
  senders: readonly string[],
  send: (from: string) => Promise<SendResult>,
): Promise<{ from: string; error: SendResult["error"] }> => {
  if (senders.length === 0) {
    throw new Error("sendWithFallback requires at least one sender");
  }
  let last: { from: string; error: SendResult["error"] } = {
    from: senders[0],
    error: null,
  };
  for (let i = 0; i < senders.length; i++) {
    const from = senders[i];
    const { error } = await send(from);
    last = { from, error };
    if (!error || !isSenderError(error)) return last;
    if (i < senders.length - 1) {
      // No recipient address here: PII.
      console.warn(
        `[email] sender ${from} failed (${error.message}); falling back to ${senders[i + 1]}`,
      );
    }
  }
  return last;
};
