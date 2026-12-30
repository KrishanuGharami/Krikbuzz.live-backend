// Real-time fan chat rate limiting and layered moderation service.

const MAX_MESSAGES_PER_WINDOW = 5;
const WINDOW_MS = 10_000;
const MAX_CHAT_LENGTH = 300;

// In-memory rolling window per user ID (documented scaling note for multi-instance Redis upgrade)
const userMessageTimestamps = new Map();

export function resetRateLimits() {
  userMessageTimestamps.clear();
}

export function checkChatRateLimit(userId, now = Date.now()) {
  const key = String(userId);
  const cutoff = now - WINDOW_MS;
  const recent = (userMessageTimestamps.get(key) || []).filter((ts) => ts > cutoff);

  if (recent.length >= MAX_MESSAGES_PER_WINDOW) {
    const retryAfterMs = Math.max(100, recent[0] + WINDOW_MS - now);
    userMessageTimestamps.set(key, recent);
    return { allowed: false, retryAfterSec: Math.ceil(retryAfterMs / 1000) };
  }

  recent.push(now);
  userMessageTimestamps.set(key, recent);
  return { allowed: true, remaining: MAX_MESSAGES_PER_WINDOW - recent.length };
}

export function rollbackChatRateLimit(userId) {
  const key = String(userId);
  const recent = userMessageTimestamps.get(key);
  if (recent && recent.length > 0) {
    recent.pop();
    userMessageTimestamps.set(key, recent);
  }
}

// Local deterministic filter for obvious abusive language, slurs, harassment, and threats.
const ABUSIVE_PATTERNS = [
  /\b(idiot|moron|stupid\s+fool|loser|trash|scumbag|bastard|asshole|bitch|fuck|fucking|shit|motherfucker|dickhead|cunt|slut|whore)\b/i,
  /\b(kill\s+yourself|kys|go\s+die|i\s+will\s+kill|murder\s+you|die\s+in\s+a\s+fire|hope\s+you\s+die)\b/i,
  /\b(nigger|nigga|faggot|retard|chink|spic|kike|raghead)\b/i,
  /\b(shut\s+the\s+fuck\s+up|stfu|fuck\s+off|piece\s+of\s+shit|pos)\b/i,
];

export function runLocalAbuseCheck(text) {
  // Normalize simple leetspeak obfuscations for local check
  const normalized = text
    .toLowerCase()
    .replace(/[@4]/g, 'a')
    .replace(/[3]/g, 'e')
    .replace(/[1!]/g, 'i')
    .replace(/[0]/g, 'o')
    .replace(/[$5]/g, 's')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ');

  for (const pattern of ABUSIVE_PATTERNS) {
    if (pattern.test(text) || pattern.test(normalized)) {
      return {
        allowed: false,
        reason: 'Message contains abusive or offensive language.',
      };
    }
  }
  return { allowed: true };
}

export function validateChatText(rawText) {
  if (typeof rawText !== 'string') {
    return { valid: false, error: 'Message text must be a string.' };
  }
  const trimmed = rawText.trim();
  if (!trimmed) {
    return { valid: false, error: 'Message cannot be empty.' };
  }
  if (trimmed.length > MAX_CHAT_LENGTH) {
    return { valid: false, error: `Message must be ${MAX_CHAT_LENGTH} characters or fewer.` };
  }
  return { valid: true, text: trimmed };
}

/**
 * Full moderation pipeline:
 *  1) Local rule-based abuse filter -> returns 422 immediately if matched.
 *  2) Real AI contextual moderation (when configured).
 *  3) Safe failure handling: NEVER silently bypasses moderation when an AI provider fails or is missing
 *     (unless ALLOW_LOCAL_MODERATION_FALLBACK=true is explicitly opted into for offline local dev/tests).
 */
export async function moderateMessage(text, aiService, config) {
  const local = runLocalAbuseCheck(text);
  if (!local.allowed) {
    return {
      status: 422,
      allowed: false,
      mode: 'local_filter',
      reason: local.reason,
    };
  }

  if (aiService.isConfigured()) {
    try {
      const aiResult = await aiService.moderateChatMessage(text);
      if (!aiResult.allowed) {
        return {
          status: 422,
          allowed: false,
          mode: 'ai',
          reason: aiResult.reason || 'Message flagged as abusive by moderation.',
        };
      }
      return {
        status: 200,
        allowed: true,
        mode: 'ai',
      };
    } catch (err) {
      console.error('[chat] AI moderation unavailable:', err.message);
      return {
        status: 503,
        allowed: false,
        mode: 'unavailable',
        reason: 'Chat moderation service is temporarily unavailable. Your message was not posted.',
      };
    }
  }

  // No AI provider configured at all
  if (config.allowLocalModerationFallback) {
    return {
      status: 200,
      allowed: true,
      mode: 'local_only_dev',
    };
  }

  return {
    status: 503,
    allowed: false,
    mode: 'unconfigured',
    reason: 'AI chat moderation is not configured on this server. Message was not posted.',
  };
}
