import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Message } from "@grammyjs/types";
import type { Bot } from "grammy";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  collectPluginCommandInboundMedia,
  formatStructuredShares,
  resolveTrustedLocalFile,
} from "./plugin-command-inbound-media.js";

const message = (fields: Partial<Message>): Message =>
  ({ message_id: 1, date: 0, chat: { id: 1, type: "private" }, ...fields }) as Message;

describe("formatStructuredShares", () => {
  it("returns an empty string for plain messages", () => {
    expect(formatStructuredShares(message({ text: "hi" }))).toBe("");
    expect(formatStructuredShares(undefined)).toBe("");
  });

  it("formats a contact", () => {
    expect(
      formatStructuredShares(
        message({ contact: { phone_number: "+15550000", first_name: "Ada", last_name: "L" } }),
      ),
    ).toBe("[Contact: Ada L — +15550000]");
  });

  it("formats a venue once, not also as a bare location", () => {
    const out = formatStructuredShares(
      message({
        location: { latitude: 1, longitude: 2 },
        venue: { location: { latitude: 1, longitude: 2 }, title: "Cafe", address: "Main St" },
      }),
    );
    expect(out).toBe('[Venue: "Cafe" — Main St (lat 1, lon 2)]');
  });

  it("formats a live location", () => {
    expect(
      formatStructuredShares(message({ location: { latitude: 1, longitude: 2, live_period: 60 } })),
    ).toBe("[Location: lat 1, lon 2 (live for 60s)]");
  });
});

describe("collectPluginCommandInboundMedia", () => {
  let home: string;

  beforeEach(async () => {
    home = await fs.mkdtemp(path.join(os.tmpdir(), "inbound-media-"));
    vi.spyOn(os, "homedir").mockReturnValue(home);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(new Uint8Array([1, 2, 3]))),
    );
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    await fs.rm(home, { recursive: true, force: true });
  });

  const fakeBot = (getFile = vi.fn(async (id: string) => ({ file_path: `photos/${id}.jpg` }))) =>
    ({ token: "TEST_TOKEN", api: { getFile } }) as unknown as Bot;

  it("returns nothing extra for a text-only command", async () => {
    const out = await collectPluginCommandInboundMedia({
      bot: fakeBot(),
      msg: message({ text: "/claude hi" }),
    });
    expect(out).toEqual({ attachments: [], replyTo: null, structured: "" });
  });

  it("downloads the largest photo and tags replied-to media", async () => {
    const out = await collectPluginCommandInboundMedia({
      bot: fakeBot(),
      msg: message({
        caption: "/claude look",
        photo: [
          { file_id: "small", file_unique_id: "s", width: 1, height: 1 },
          { file_id: "large", file_unique_id: "l", width: 9, height: 9 },
        ],
        reply_to_message: message({
          message_id: 7,
          text: "earlier",
          from: { id: 2, is_bot: false, first_name: "Bo", username: "bo" },
          document: {
            file_id: "doc1",
            file_unique_id: "d",
            file_name: "a.pdf",
            mime_type: "application/pdf",
          },
        }) as Message["reply_to_message"],
      }),
    });

    expect(out.attachments.map((a) => [a.mime, a.fromReply])).toEqual([
      ["image/jpeg", false],
      ["application/pdf", true],
    ]);
    expect(out.attachments[1]?.originalName).toBe("a.pdf");
    expect(
      out.attachments[0]?.path.startsWith(path.join(home, ".openclaw", "media", "inbound")),
    ).toBe(true);
    expect(fetch).toHaveBeenCalledWith(
      "https://api.telegram.org/file/botTEST_TOKEN/photos/large.jpg",
    );
    expect(out.replyTo).toMatchObject({
      text: "earlier",
      fromUser: "bo",
      messageId: 7,
      hasMedia: true,
      fromBot: false,
    });
  });

  it("skips a failed download without dropping the others", async () => {
    const getFile = vi
      .fn()
      .mockRejectedValueOnce(new Error("telegram down"))
      .mockResolvedValue({ file_path: "voice/v.ogg" });
    const out = await collectPluginCommandInboundMedia({
      bot: fakeBot(getFile),
      msg: message({
        caption: "/claude",
        video: { file_id: "v1", file_unique_id: "v", width: 1, height: 1, duration: 1 },
        voice: { file_id: "voice1", file_unique_id: "vo", duration: 1 },
      }),
    });
    expect(out.attachments.map((a) => a.mime)).toEqual(["audio/ogg"]);
  });

  // Fork-local (kwaku): album support. `albumMessages` carries every part of a Telegram album
  // (the command part included); reply-to media still comes from `msg` only.
  it("collects every album part's media in message order, then the replied-to media", async () => {
    const part = (id: number, extra: Partial<Message> = {}) =>
      message({
        message_id: id,
        media_group_id: "G1",
        photo: [{ file_id: `album-part-${id}`, file_unique_id: `u${id}`, width: 9, height: 9 }],
        ...extra,
      });
    const commandPart = part(502, {
      caption: "/claude all",
      reply_to_message: message({
        message_id: 7,
        photo: [{ file_id: "replied-photo", file_unique_id: "r", width: 9, height: 9 }],
      }) as Message["reply_to_message"],
    });
    const getFile = vi.fn(async (id: string) => ({ file_path: `photos/${id}.jpg` }));

    const out = await collectPluginCommandInboundMedia({
      bot: fakeBot(getFile),
      msg: commandPart,
      albumMessages: [part(503), commandPart, part(501)],
    } as Parameters<typeof collectPluginCommandInboundMedia>[0]);

    expect(getFile.mock.calls.map(([id]) => id)).toEqual([
      "album-part-501",
      "album-part-502",
      "album-part-503",
      "replied-photo",
    ]);
    expect(
      out.attachments.map((a) => [a.path.match(/(part-\d+|d-photo)\./)?.[1], a.fromReply]),
    ).toEqual([
      ["part-501", false],
      ["part-502", false],
      ["part-503", false],
      ["d-photo", true],
    ]);
    expect(out.replyTo).toMatchObject({ messageId: 7, hasMedia: true });
  });

  it("treats an album list holding only the command message like a single message", async () => {
    const msg = message({
      caption: "/claude one",
      photo: [{ file_id: "solo", file_unique_id: "s", width: 9, height: 9 }],
    });
    const out = await collectPluginCommandInboundMedia({
      bot: fakeBot(),
      msg,
      albumMessages: [msg],
    } as Parameters<typeof collectPluginCommandInboundMedia>[0]);
    expect(out.attachments.map((a) => [a.mime, a.fromReply])).toEqual([["image/jpeg", false]]);
  });

  it("labels stickers by kind", async () => {
    const out = await collectPluginCommandInboundMedia({
      bot: fakeBot(),
      msg: message({
        text: "/claude",
        sticker: {
          file_id: "st",
          file_unique_id: "st",
          type: "regular",
          width: 1,
          height: 1,
          is_animated: true,
          is_video: false,
          set_name: "cats",
          emoji: "x",
        },
      }),
    });
    expect(out.attachments[0]).toMatchObject({
      mime: "application/x-tgsticker",
      originalName: "sticker-cats-x",
    });
  });
});

describe("self-hosted Bot API server files (fork-local, big-files)", () => {
  let home: string;
  let root: string;
  beforeEach(async () => {
    home = await fs.mkdtemp(path.join(os.tmpdir(), "inbound-local-"));
    root = path.join(home, "tba");
    await fs.mkdir(path.join(root, "111:tok", "videos"), { recursive: true });
    vi.spyOn(os, "homedir").mockReturnValue(home);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(new Uint8Array([9]))),
    );
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    await fs.rm(home, { recursive: true, force: true });
  });
  const botWith = (filePath: string) =>
    ({
      token: "111:tok",
      api: { getFile: vi.fn(async () => ({ file_path: filePath })) },
    }) as unknown as Bot;
  const video = message({
    caption: "/claude describe",
    video: {
      file_id: "v1",
      file_unique_id: "v",
      width: 1,
      height: 1,
      duration: 1,
      mime_type: "video/mp4",
    },
  });

  it("[S3|H] an in-root absolute path is copied from disk, no download", async () => {
    const src = path.join(root, "111:tok", "videos", "file_0.mp4");
    await fs.writeFile(src, "VIDEO");
    const out = await collectPluginCommandInboundMedia({
      bot: botWith(src),
      msg: video,
      trustedLocalFileRoots: [root],
      apiRoot: "http://127.0.0.1:8081",
    });
    expect(out.attachments).toHaveLength(1);
    expect(
      out.attachments[0].path.startsWith(path.join(home, ".openclaw", "media", "inbound")),
    ).toBe(true);
    expect(await fs.readFile(out.attachments[0].path, "utf8")).toBe("VIDEO");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("[S3|U] an absolute path outside the roots, or escaping with .., is refused and reported", async () => {
    const warn = vi.fn();
    for (const p of ["/etc/passwd", path.join(root, "..", "secret.txt")]) {
      const out = await collectPluginCommandInboundMedia({
        bot: botWith(p),
        msg: video,
        trustedLocalFileRoots: [root],
        warn,
      });
      expect(out.attachments).toEqual([]);
    }
    expect(warn).toHaveBeenCalledTimes(2);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("[S3|U] a symlink inside a root that points outside every root is refused", async () => {
    const outside = path.join(home, "secret.txt");
    await fs.writeFile(outside, "S");
    const link = path.join(root, "111:tok", "videos", "link.mp4");
    await fs.symlink(outside, link);
    const warn = vi.fn();
    const out = await collectPluginCommandInboundMedia({
      bot: botWith(link),
      msg: video,
      trustedLocalFileRoots: [root],
      warn,
    });
    expect(out.attachments).toEqual([]);
    expect(warn.mock.calls[0][0]).toMatch(/outside trustedLocalFileRoots/);
  });

  it("[S3|U] an in-root file deleted before the copy → reported missing, not silently dropped", async () => {
    const warn = vi.fn();
    const out = await collectPluginCommandInboundMedia({
      bot: botWith(path.join(root, "111:tok", "videos", "gone.mp4")),
      msg: video,
      trustedLocalFileRoots: [root],
      warn,
    });
    expect(out.attachments).toEqual([]);
    expect(warn.mock.calls[0][0]).toMatch(/unavailable/);
  });

  it("[S3|U] a failed download never puts the bot token in the warning", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("fetch failed for http://x/file/bot111:tok/videos/a.mp4");
      }),
    );
    const warn = vi.fn();
    await collectPluginCommandInboundMedia({ bot: botWith("videos/a.mp4"), msg: video, warn });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).not.toContain("111:tok");
  });

  it("[S3|E] no roots configured (the laptop) and a relative path → today's download from the configured root", async () => {
    const out = await collectPluginCommandInboundMedia({
      bot: botWith("videos/file_1.mp4"),
      msg: video,
    });
    expect(out.attachments).toHaveLength(1);
    expect(vi.mocked(fetch).mock.calls[0][0]).toBe(
      "https://api.telegram.org/file/bot111:tok/videos/file_1.mp4",
    );
  });

  it("[S3|H] a relative path with a self-hosted apiRoot downloads from that root, not the cloud", async () => {
    await collectPluginCommandInboundMedia({
      bot: botWith("videos/x.mp4"),
      msg: video,
      apiRoot: "http://127.0.0.1:8081/",
    });
    expect(vi.mocked(fetch).mock.calls[0][0]).toBe(
      "http://127.0.0.1:8081/file/bot111:tok/videos/x.mp4",
    );
  });

  it("[S3|U] a relative download that fails is reported, not dropped silently", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("nope", { status: 404 })),
    );
    const warn = vi.fn();
    const out = await collectPluginCommandInboundMedia({
      bot: botWith("videos/a.mp4"),
      msg: video,
      warn,
    });
    expect(out.attachments).toEqual([]);
    expect(warn.mock.calls[0][0]).toMatch(/unavailable: download returned 404/);
  });

  it("resolveTrustedLocalFile is lexical and rejects the root itself", () => {
    expect(resolveTrustedLocalFile("/a/b/c.mp4", ["/a/b"])).toBe("/a/b/c.mp4");
    expect(resolveTrustedLocalFile("/a/b", ["/a/b"])).toBeNull();
    expect(resolveTrustedLocalFile("/a/bc/x", ["/a/b"])).toBeNull();
    expect(resolveTrustedLocalFile("rel/x", ["/a/b"])).toBeNull();
    expect(resolveTrustedLocalFile("/a/x", undefined)).toBeNull();
  });
});
