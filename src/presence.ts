import {
  validateBotAvatarXdcFile as validateBaseBotAvatarXdcFile,
  type ValidatedBotAvatarPack,
} from "chat-primitives/webxdc";

export {
  VALID_PRESENCE_KINDS,
  buildPresenceEvent,
  sanitizeSingleLine,
  type PresenceEvent,
  type PresenceKind,
} from "chat-primitives/primitives";

export {
  FRAME_TYPE_CONTROL,
  MAX_AVATAR_ARCHIVE_BYTES,
  MAX_AVATAR_IMAGE_SIDE,
  MAX_AVATAR_JSON_BYTES,
  MAX_AVATAR_LOTTIE_BYTES,
  MAX_AVATAR_POSTER_BYTES,
  MAX_AVATAR_STATE_FRAMES,
  MAX_AVATAR_STATES,
  MAX_AVATAR_VIDEO_ARCHIVE_BYTES,
  MAX_AVATAR_VIDEO_BYTES,
  REALTIME_HEADER_BYTES,
  REALTIME_MAX_BYTES,
  encodeControlFrame,
  getPresenceXdcBuffer,
  type ValidatedBotAvatarPack,
} from "chat-primitives/webxdc";

export function validateBotAvatarXdcFile(
  filePath: string,
): ({ ok: true } & ValidatedBotAvatarPack) | { ok: false; error: string } {
  const res = validateBaseBotAvatarXdcFile(filePath);
  if (!res.ok) return res;
  return { ok: true, ...res.pack };
}
