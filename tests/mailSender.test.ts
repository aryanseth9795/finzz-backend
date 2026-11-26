import { describe, it, expect, vi, afterEach } from "vitest";
import { MAIL_SENDERS, sendWithFallback, isSenderError } from "../src/services/mailSender.js";

const UNVERIFIED = { name: "validation_error", statusCode: 403, message: "The aryanseth.in domain is not verified" };

afterEach(() => vi.restoreAllMocks());

describe("sendWithFallback", () => {
  it("lists aryanseth.in first and aryantechie.in as fallback (bare addresses)", () => {
    expect(MAIL_SENDERS).toEqual(["noreply@aryanseth.in", "noreply@aryantechie.in"]);
  });

  it("uses only the primary when it succeeds", async () => {
    const send = vi.fn().mockResolvedValue({ error: null });
    const r = await sendWithFallback(MAIL_SENDERS, send);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(MAIL_SENDERS[0]);
    expect(r).toEqual({ from: MAIL_SENDERS[0], error: null });
  });

  it("falls back to the second sender when the primary fails, without logging PII", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const send = vi
      .fn()
      .mockResolvedValueOnce({ error: UNVERIFIED })
      .mockResolvedValueOnce({ error: null });
    const r = await sendWithFallback(MAIL_SENDERS, send);
    expect(send).toHaveBeenCalledTimes(2);
    expect(r).toEqual({ from: MAIL_SENDERS[1], error: null });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0].join(" "))).toContain("not verified");
  });

  it("returns the last error and sender when all fail", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const send = vi
      .fn()
      .mockResolvedValueOnce({ error: { ...UNVERIFIED, message: "first" } })
      .mockResolvedValueOnce({ error: { ...UNVERIFIED, message: "second" } });
    const r = await sendWithFallback(MAIL_SENDERS, send);
    expect(r.from).toBe(MAIL_SENDERS[1]);
    expect(r.error?.message).toBe("second");
  });

  it("throws on an empty sender list", async () => {
    await expect(sendWithFallback([], vi.fn())).rejects.toThrow();
  });

  // Review R7: only a sender/domain problem may switch sender. A network error
  // may already have been delivered (a second OTP mail), and rate limits apply
  // to both senders alike.
  it.each([
    ["rate limit", { name: "rate_limit_exceeded", statusCode: 429, message: "Too many requests" }],
    ["daily quota", { name: "daily_quota_exceeded", statusCode: 429, message: "quota" }],
    ["network/unknown", { name: "application_error", statusCode: null, message: "fetch failed" }],
    ["bad recipient", { name: "validation_error", statusCode: 422, message: "Invalid `to` field" }],
  ])("does not fall back on %s", async (_label, error) => {
    const send = vi.fn().mockResolvedValue({ error });
    const r = await sendWithFallback(MAIL_SENDERS, send);
    expect(send).toHaveBeenCalledTimes(1);
    expect(r).toEqual({ from: MAIL_SENDERS[0], error });
  });

  it("treats an unverified domain and an invalid from address as sender errors", () => {
    expect(isSenderError(UNVERIFIED)).toBe(true);
    expect(isSenderError({ name: "invalid_from_address", statusCode: 422, message: "x" })).toBe(true);
    expect(isSenderError({ name: "validation_error", statusCode: 422, message: "x" })).toBe(false);
    expect(isSenderError(null)).toBe(false);
  });
});
