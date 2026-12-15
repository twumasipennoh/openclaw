import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Bot, Context } from "grammy";
import type { PluginCommandContext } from "openclaw/plugin-sdk/channel-core";
import { formatErrorMessage } from "openclaw/plugin-sdk/ssrf-runtime";
import { normalizeTelegramApiRoot } from "./api-root.js";

type TelegramMessage = NonNullable<Context["message"]>;
type PluginCommandAttachment = NonNullable<PluginCommandContext["attachments"]>[number];
type PluginCommandReplyTo = NonNullable<PluginCommandContext["replyTo"]>;

export type PluginCommandInboundMedia = {
  attachments: PluginCommandAttachment[];
  replyTo: PluginCommandReplyTo | null;
  structured: string;
};

/** The absolute path when it sits inside one of the roots (lexical check, like delivery.resolve-media.ts), else null. */
export function resolveTrustedLocalFile(
  filePath: string,
  roots: readonly string[] | undefined,
): string | null {
  if (!path.isAbsolute(filePath)) {
    return null;
  }
  const normalized = path.normalize(filePath);
  for (const root of roots ?? []) {
    const rel = path.relative(root, normalized);
    if (rel && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)) {
      return normalized;
    }
  }
  return null;
}

const inboundMediaDir = () => path.join(os.homedir(), ".openclaw", "media", "inbound");

/**
 * Downloads media from a plugin-command message (and the message it replies to)
 * and formats contact/location/venue/poll shares, so plugin handlers can see them.
 */
export async function collectPluginCommandInboundMedia(params: {
  bot: Bot;
  msg: TelegramMessage;
  /** Every part of the Telegram album `msg` belongs to (fork-local: album support); `msg` alone when unset. */
  albumMessages?: TelegramMessage[];
  warn?: (message: string) => void;
  /** Fork-local (big-files): the Bot API root the bot uses (self-hosted server or the cloud). */
  apiRoot?: string;
  /** Fork-local (big-files): absolute file_path values inside these roots are read from disk, not downloaded. */
  trustedLocalFileRoots?: readonly string[];
}): Promise<PluginCommandInboundMedia> {
  const { bot, msg } = params;
  const attachments: PluginCommandAttachment[] = [];

  const download = async (
    fileId: string,
    mime: string,
    originalName: string | null,
    fromReply: boolean,
  ) => {
    try {
      const file = await bot.api.getFile(fileId);
      if (!file?.file_path) {
        return;
      }
      const dir = inboundMediaDir();
      await fs.mkdir(dir, { recursive: true });
      const ext = file.file_path.match(/\.[A-Za-z0-9]+$/)?.[0] ?? "";
      const name = `${Date.now()}-${fileId.slice(-8)}${ext}`;
      const filePath = path.join(dir, name);
      if (path.isAbsolute(file.file_path)) {
        // A self-hosted Bot API server in --local mode returns where the file sits on this machine. Copy it
        // (streamed, never buffered) only from inside a trusted root; anything else is reported, not read.
        const local = resolveTrustedLocalFile(file.file_path, params.trustedLocalFileRoots);
        // Check again after symlinks: a link inside a root must not reach a file outside every root.
        // A missing file throws here and is reported as unavailable by the catch below.
        const real = local ? await fs.realpath(local) : null;
        const realRoots = await Promise.all(
          (params.trustedLocalFileRoots ?? []).map((r) => fs.realpath(r).catch(() => r)),
        );
        if (!local || !real || !resolveTrustedLocalFile(real, realRoots)) {
          params.warn?.(
            `attachment ${originalName || fileId} is outside trustedLocalFileRoots; not read`,
          );
          return;
        }
        await fs.copyFile(real, filePath);
      } else {
        const root = normalizeTelegramApiRoot(params.apiRoot);
        const resp = await fetch(`${root}/file/bot${bot.token}/${file.file_path}`);
        if (!resp.ok) {
          params.warn?.(
            `attachment ${originalName || fileId} unavailable: download returned ${resp.status}`,
          );
          return;
        }
        const buf = Buffer.from(await resp.arrayBuffer());
        await fs.writeFile(filePath, buf);
      }
      attachments.push({ path: filePath, mime, originalName: originalName || name, fromReply });
    } catch (err) {
      // One failed download shouldn't drop the rest, but say which one went missing.
      params.warn?.(
        `attachment ${originalName || fileId} unavailable: ${formatErrorMessage(err).replaceAll(bot.token, "<token>").replaceAll(encodeURIComponent(bot.token), "<token>")}`,
      );
    }
  };

  const scan = async (src: TelegramMessage | undefined, fromReply: boolean) => {
    if (!src) {
      return;
    }
    const largestPhoto = Array.isArray(src.photo) ? src.photo.at(-1) : undefined;
    if (largestPhoto) {
      await download(largestPhoto.file_id, "image/jpeg", null, fromReply);
    }
    if (src.animation?.file_id) {
      await download(
        src.animation.file_id,
        src.animation.mime_type || "video/mp4",
        src.animation.file_name || null,
        fromReply,
      );
    }
    if (src.video?.file_id) {
      await download(
        src.video.file_id,
        src.video.mime_type || "video/mp4",
        src.video.file_name || null,
        fromReply,
      );
    }
    if (src.video_note?.file_id) {
      await download(src.video_note.file_id, "video/mp4", null, fromReply);
    }
    if (src.document?.file_id) {
      await download(
        src.document.file_id,
        src.document.mime_type || "application/octet-stream",
        src.document.file_name || null,
        fromReply,
      );
    }
    if (src.voice?.file_id) {
      await download(src.voice.file_id, src.voice.mime_type || "audio/ogg", null, fromReply);
    }
    if (src.audio?.file_id) {
      await download(
        src.audio.file_id,
        src.audio.mime_type || "audio/mpeg",
        src.audio.file_name || null,
        fromReply,
      );
    }
    if (src.sticker?.file_id) {
      const sticker = src.sticker;
      const mime = sticker.is_video
        ? "video/webm"
        : sticker.is_animated
          ? "application/x-tgsticker"
          : "image/webp";
      const name = sticker.set_name ? `sticker-${sticker.set_name}-${sticker.emoji || "x"}` : null;
      await download(sticker.file_id, mime, name, fromReply);
    }
  };

  try {
    const parts = params.albumMessages?.length
      ? [...params.albumMessages].sort((a, b) => a.message_id - b.message_id)
      : [msg];
    for (const part of parts) {
      await scan(part, false);
    }
    await scan(msg.reply_to_message as TelegramMessage | undefined, true);
  } catch (err) {
    params.warn?.(`inbound-media: ${err instanceof Error ? err.message : String(err)}`);
  }

  let replyTo: PluginCommandReplyTo | null = null;
  const reply = msg.reply_to_message as TelegramMessage | undefined;
  if (reply) {
    const text =
      (typeof reply.text === "string" && reply.text) ||
      (typeof reply.caption === "string" && reply.caption) ||
      null;
    const fromUser = reply.from ? reply.from.username || reply.from.first_name || null : null;
    const hasMedia = Boolean(
      reply.photo ||
      reply.video ||
      reply.video_note ||
      reply.animation ||
      reply.document ||
      reply.voice ||
      reply.audio ||
      reply.sticker,
    );
    const structured = formatStructuredShares(reply);
    if (text || fromUser || hasMedia || structured) {
      replyTo = {
        text,
        fromUser,
        messageId: reply.message_id,
        hasMedia,
        fromBot: Boolean(reply.from?.is_bot),
        structured,
      };
    }
  }

  return { attachments, replyTo, structured: formatStructuredShares(msg) };
}

/** Formats contact/location/venue/poll shares as one plain-text line each. */
export function formatStructuredShares(src: TelegramMessage | undefined): string {
  if (!src) {
    return "";
  }
  const lines: string[] = [];
  if (src.contact) {
    const c = src.contact;
    const name = [c.first_name, c.last_name].filter(Boolean).join(" ");
    lines.push(
      `[Contact: ${name || "(no name)"} — ${c.phone_number || "(no phone)"}${c.vcard ? " — vCard present" : ""}]`,
    );
  }
  if (src.location && !src.venue) {
    const l = src.location;
    const live = l.live_period ? ` (live for ${l.live_period}s)` : "";
    lines.push(`[Location: lat ${l.latitude}, lon ${l.longitude}${live}]`);
  }
  if (src.venue) {
    const v = src.venue;
    const coord = v.location ? ` (lat ${v.location.latitude}, lon ${v.location.longitude})` : "";
    lines.push(`[Venue: "${v.title || "(untitled)"}" — ${v.address || "(no address)"}${coord}]`);
  }
  if (src.poll) {
    const p = src.poll;
    const opts = p.options.map((o) => `${o.text} (${o.voter_count || 0})`).join(", ");
    const closed = p.is_closed ? " — closed" : "";
    const anon = p.is_anonymous ? " (anonymous)" : "";
    lines.push(
      `[Poll${anon}: "${p.question || "(no question)"}" — ${opts || "(no options)"} — total ${p.total_voter_count || 0} votes${closed}]`,
    );
  }
  return lines.join("\n");
}
