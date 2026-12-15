// Telegram tests cover request timeouts plugin behavior.
import { describe, expect, it } from "vitest";
import { isSelfHostedTelegramUrl } from "./client-fetch.js";
import {
  resolveTelegramRequestTimeoutMs,
  TELEGRAM_SELF_HOSTED_GETFILE_TIMEOUT_MS,
} from "./request-timeouts.js";

const MIB = 1024 * 1024;

describe("resolveTelegramRequestTimeoutMs", () => {
  it("keeps table guards for uploads that fit inside them", () => {
    expect(resolveTelegramRequestTimeoutMs("sendphoto", undefined, MIB)).toBe(30_000);
    // 30 MiB moves in 15s at 2 MiB/s; with the 15s margin that is the table value.
    expect(resolveTelegramRequestTimeoutMs("senddocument", undefined, 30 * MIB)).toBe(30_000);
  });

  it("adds transfer time for uploads that outgrow their table guard", () => {
    expect(resolveTelegramRequestTimeoutMs("senddocument", undefined, 30 * MIB + 1)).toBe(31_000);
    expect(resolveTelegramRequestTimeoutMs("sendvideo", undefined, 100 * MIB)).toBe(65_000);
    expect(resolveTelegramRequestTimeoutMs("sendvideo", undefined, 900 * MIB)).toBe(465_000);
    expect(resolveTelegramRequestTimeoutMs("sendmediagroup", undefined, 200 * MIB)).toBe(115_000);
  });

  it("caps upload guards at 30 minutes", () => {
    expect(resolveTelegramRequestTimeoutMs("sendvideo", undefined, 8 * 1024 * MIB)).toBe(1_800_000);
  });

  it("ignores upload size for getUpdates and unusable sizes", () => {
    expect(resolveTelegramRequestTimeoutMs("getupdates", undefined, 100 * MIB)).toBe(45_000);
    expect(resolveTelegramRequestTimeoutMs("sendvideo", undefined, Number.NaN)).toBe(30_000);
    expect(resolveTelegramRequestTimeoutMs("sendvideo", undefined, -1)).toBe(30_000);
  });
});

describe("self-hosted Bot API server getFile timeout (fork-local, big-files)", () => {
  it("cloud getFile keeps 30 s; a self-hosted server gets 600 s", () => {
    expect(resolveTelegramRequestTimeoutMs("getfile")).toBe(30_000);
    expect(resolveTelegramRequestTimeoutMs("getfile", undefined, undefined, true)).toBe(
      TELEGRAM_SELF_HOSTED_GETFILE_TIMEOUT_MS,
    );
    expect(TELEGRAM_SELF_HOSTED_GETFILE_TIMEOUT_MS).toBe(600_000);
  });
  it("other methods on a self-hosted server are unchanged", () => {
    expect(resolveTelegramRequestTimeoutMs("sendmessage", undefined, undefined, true)).toBe(
      resolveTelegramRequestTimeoutMs("sendmessage"),
    );
  });
  it("a larger configured timeoutSeconds still wins", () => {
    expect(resolveTelegramRequestTimeoutMs("getfile", 900, undefined, true)).toBe(900_000);
  });
  it("detects self-hosted URLs", () => {
    expect(isSelfHostedTelegramUrl("http://127.0.0.1:8081/botX/getFile")).toBe(true);
    expect(isSelfHostedTelegramUrl("https://api.telegram.org/botX/getFile")).toBe(false);
    expect(isSelfHostedTelegramUrl(new URL("http://127.0.0.1:8081/botX/getFile"))).toBe(true);
    expect(isSelfHostedTelegramUrl({ url: "https://api.telegram.org/botX/getMe" })).toBe(false);
    expect(isSelfHostedTelegramUrl(undefined)).toBe(false);
  });
});
