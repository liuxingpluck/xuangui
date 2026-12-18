import { createRouteError } from './HttpCore.ts';


/** 按解压后实际收到的字节限制上游 JSON，正文未读完时及时释放传输流。 */
export async function readUpstreamText(response: Response, byteLimit: number): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return '';
  const decoder = new TextDecoder();
  let total = 0;
  let text = '';
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) return text + decoder.decode();
      total += part.value.byteLength;
      if (total > byteLimit) {
        throw createRouteError({ statusCode: 502, message: '上游响应超过允许大小' });
      }
      text += decoder.decode(part.value, { stream: true });
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}


/** 仅接受 JSON 对象，避免供应商状态页面被当成空文本成功回复。 */
export async function readUpstreamObject(response: Response, byteLimit = 2 * 1024 * 1024) {
  try {
    const text = await readUpstreamText(response, byteLimit);
    const data: unknown = JSON.parse(text);
    if (typeof data === 'object' && data !== null && !Array.isArray(data)) {
      return data as Record<string, unknown>;
    }
  } catch { /* 对调用方隐藏原始上游响应与内部错误。 */ }
  throw createRouteError({ statusCode: 502, message: '上游服务返回了无效响应格式' });
}
