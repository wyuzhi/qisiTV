// BeefTV 提示词缓存前移适配器：绑定 <beeftv_studio>/<beeftv_plan> 易变尾块判定与环境变量。
// 通用缓存断点前移逻辑位于 ./extensions/pi-creative-media/prompt-cache.mjs。
import {
  adaptProviderPromptCache as adaptGenericPromptCache,
  resolveCacheRetention,
} from './extensions/pi-creative-media/prompt-cache.mjs';
import { isTransientStudioTailText } from './studio-digest.mjs';

export function resolveHostCacheRetention(env = process.env) {
  return resolveCacheRetention(env, {
    envVar: 'BEEFTV_AGENT_CACHE_RETENTION',
    defaultRetention: 'long',
  });
}

export function adaptProviderPromptCache(payload, api) {
  return adaptGenericPromptCache(payload, api, {
    isTransientTailText: isTransientStudioTailText,
  });
}
