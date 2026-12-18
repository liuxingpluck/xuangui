/** 双端共用的剪贴板和拖拽文件提取器。 */


/** 优先使用浏览器给出的文件清单，缺失时从剪贴板逐项取得可读取的文件。 */
export function extractDataTransferFiles(data: DataTransfer | null): readonly File[] {
  if (data === null) return [];
  if (data.files.length > 0) return Array.from(data.files);
  const result: File[] = [];
  for (let idx = 0; idx < data.items.length; idx += 1) {
    const item = data.items[idx];
    const f = item?.kind === 'file' ? item.getAsFile() : null;
    if (f !== null) result.push(f);
  }
  return result;
}
