/** 同一键只执行一个任务。任务失败不阻断后继，最后离开的任务释放队列引用。 */
export async function withKeyLock<T>(
  tails: Map<string, Promise<void>>, key: string, task: () => Promise<T>,
): Promise<T> {
  const previous = tails.get(key);
  const gate = Promise.withResolvers<void>();
  tails.set(key, gate.promise);
  try {
    await previous;
    return await task();
  } finally {
    gate.resolve();
    if (tails.get(key) === gate.promise) tails.delete(key);
  }
}
