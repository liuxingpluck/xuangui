/** 将供应商错误分类，B5 只决定是否切换候选与写入冷却。 */
export function classifyModelError(message: string): 'invalid' | 'cooldown' | 'retry' {
  const invalid = /\bHTTP\s+400\b|参数 JSON 解析失败|返回空 choices|缺少有效的 choice\.message/iu;
  if (invalid.test(message)) return 'invalid';
  if (/\bHTTP\s+(?:401|402|403|429)\b/iu.test(message)) return 'cooldown';
  const cooldown = /quota|exhausted|rate[\s_-]*limit|revoked|unauthenticated|unauthorized/iu;
  return cooldown.test(message) ? 'cooldown' : 'retry';
}
