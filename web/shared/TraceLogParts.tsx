/** 桌面与手机的执行轨迹共用展开状态计算和原始日志展示。 */
import type * as react from 'react';


/** 返回切换单个节点后的新集合，其他展开状态不变。 */
export function toggleKeyFlag(prev: Record<string, true>, key: string): Record<string, true> {
  const next: Record<string, true> = { ...prev };
  if (next[key] === true) {
    delete next[key];
  } else {
    next[key] = true;
  }
  return next;
}


/** 按日志原始顺序编号；只有结构化轨迹时展示提示。 */
export function RawLogLines({ lines }: { readonly lines: readonly string[] }): react.JSX.Element {
  return (
    <div className="jb-session-log__lines" role="log" aria-label="单会话原始轨迹日志">
      {lines.length === 0 && <div className="jb-empty-hint">当前仅有结构化 JSON 轨迹，尚无纯文本切片行。</div>}
      {lines.map((lineText, idx) => (
        <div key={`${String(idx)}-${lineText.slice(0, 24)}`} className="jb-log-line">
          <span className="jb-log-line__no">{String(idx + 1).padStart(3, ' ')}</span>
          <span className="jb-log-line__text">{lineText}</span>
        </div>
      ))}
    </div>
  );
}
