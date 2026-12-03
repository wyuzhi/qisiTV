// Generic prompt-cache breakpoint shifter for Pi GenerationTask.beforeProviderRequest.
// Shifts provider cache_control off a trailing transient context block back onto the immediately
// preceding stable history block so per-turn dynamic state does not bust the KV prefix cache.
import { GenerationTask, defineExtension, hook } from '@earendil-works/pi-durable';

export const VALID_CACHE_RETENTIONS = new Set(['none', 'short', 'long']);
const ANTHROPIC_CACHEABLE_TYPES = new Set(['text', 'image', 'tool_result', 'tool_use', 'tool_addition', 'tool_removal']);
const OPENAI_CACHEABLE_TYPES = new Set(['text']);

export function resolveCacheRetention(env = process.env, {
  envVar = 'PI_CACHE_RETENTION',
  defaultRetention = 'long',
} = {}) {
  const raw = String(env?.[envVar] || '').trim().toLowerCase();
  return VALID_CACHE_RETENTIONS.has(raw) ? raw : defaultRetention;
}

function isCacheableBlock(block, api) {
  if (!block || typeof block !== 'object') return false;
  if (api === 'anthropic-messages') {
    return ANTHROPIC_CACHEABLE_TYPES.has(block.type);
  }
  return OPENAI_CACHEABLE_TYPES.has(block.type);
}

function attachCacheControlToMessage(message, api, marker, isTransientTailText) {
  if (!message || typeof message !== 'object') return null;
  if (message.role === 'system' || message.role === 'developer') return null;
  if (Array.isArray(message.content)) {
    for (let i = message.content.length - 1; i >= 0; i -= 1) {
      const block = message.content[i];
      if (!isCacheableBlock(block, api)) continue;
      if (block.type === 'text' && isTransientTailText(block.text)) continue;
      const nextContent = message.content.slice();
      nextContent[i] = { ...block, cache_control: marker };
      return { ...message, content: nextContent };
    }
    return null;
  }
  if (typeof message.content === 'string' && message.content.length > 0 && !isTransientTailText(message.content)) {
    return {
      ...message,
      content: [{ type: 'text', text: message.content, cache_control: marker }],
    };
  }
  return null;
}

export function adaptProviderPromptCache(payload, api, { isTransientTailText = null } = {}) {
  if (!payload || typeof payload !== 'object' || typeof isTransientTailText !== 'function') return payload;
  const next = payload;
  if (api !== 'anthropic-messages' && api !== 'openai-completions') return next;
  const messages = next.messages;
  if (!Array.isArray(messages) || messages.length === 0) return next;
  // Skip trailing control-only system messages (e.g., mid-conversation effort output_config)
  // to locate the final user message carrying the transient tail block.
  let lastIdx = messages.length - 1;
  while (lastIdx >= 0 && messages[lastIdx]?.role === 'system') lastIdx -= 1;
  if (lastIdx < 0) return next;
  const lastMsg = messages[lastIdx];
  if (!lastMsg || lastMsg.role !== 'user' || !Array.isArray(lastMsg.content) || lastMsg.content.length === 0) {
    return next;
  }
  const tailIdx = lastMsg.content.length - 1;
  const tailBlock = lastMsg.content[tailIdx];
  if (!tailBlock || tailBlock.type !== 'text' || !tailBlock.cache_control || !isTransientTailText(tailBlock.text)) {
    return next;
  }
  const marker = tailBlock.cache_control;
  const { cache_control: _dropped, ...cleanTail } = tailBlock;
  const nextLastContent = lastMsg.content.slice();
  nextLastContent[tailIdx] = cleanTail;

  let placed = false;
  for (let i = tailIdx - 1; i >= 0; i -= 1) {
    const candidate = nextLastContent[i];
    if (!isCacheableBlock(candidate, api)) continue;
    if (candidate.type === 'text' && isTransientTailText(candidate.text)) continue;
    nextLastContent[i] = { ...candidate, cache_control: marker };
    placed = true;
    break;
  }

  const nextMessages = messages.slice();
  nextMessages[lastIdx] = { ...lastMsg, content: nextLastContent };

  if (!placed) {
    for (let m = lastIdx - 1; m >= 0; m -= 1) {
      const updated = attachCacheControlToMessage(nextMessages[m], api, marker, isTransientTailText);
      if (updated) {
        nextMessages[m] = updated;
        break;
      }
    }
  }

  return { ...next, messages: nextMessages };
}

export function createPromptCacheShifterExtension({
  name = 'pi-creative-media.prompt-cache.v1',
  isTransientTailText,
} = {}) {
  return defineExtension({
    name,
    hooks: [
      hook(GenerationTask, {
        beforeProviderRequest: ({ model, payload }) => {
          const adapted = adaptProviderPromptCache(payload, model?.api, { isTransientTailText });
          return adapted === payload ? undefined : { payload: adapted };
        },
      }),
    ],
  });
}
