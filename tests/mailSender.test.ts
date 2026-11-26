import { describe, it, expect, vi, afterEach } from "vitest";
import { MAIL_SENDERS, sendWithFallback } from "../src/services/mailSender.js";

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
      .mockResolvedValueOnce({ error: { message: "domain not verified" } })
      .mockResolvedValueOnce({ error: null });
    const r = await sendWithFallback(MAIL_SENDERS, send);
    expect(send).toHaveBeenCalledTimes(2);
    expect(r).toEqual({ from: MAIL_SENDERS[1], error: null });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0].join(" "))).toContain("domain not verified");
  });

  it("returns the last error and sender when all fail", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const send = vi
      .fn()
      .mockResolvedValueOnce({ error: { message: "first" } })
      .mockResolvedValueOnce({ error: { message: "second" } });
    const r = await sendWithFallback(MAIL_SENDERS, send);
    expect(r.from).toBe(MAIL_SENDERS[1]);
    expect(r.error?.message).toBe("second");
  });

  it("throws on an empty sender list", async () => {
    await expect(sendWithFallback([], vi.fn())).rejects.toThrow();
  });
});
