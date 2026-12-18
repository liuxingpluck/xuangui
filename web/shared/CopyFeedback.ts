/** 统一复制动作与短时反馈，旧路径、旧文档及卸载后的操作不得更新当前提示。 */
import * as antd from 'antd';
import * as react from 'react';
import * as utils from '../utils/CommonUtils.ts';


/** scope 指向当前内容或请求序号。仅最后一次成功的操作点亮 1.5 秒。 */
export function useCopyFeedback(scope: string | number) {
  const { message } = antd.App.useApp();
  const [copied, setCopied] = react.useState(false);
  const seq = react.useRef(0);
  const timer = react.useRef<number | undefined>(undefined);
  react.useLayoutEffect(() => {
    setCopied(false);
    return () => {
      seq.current += 1;
      window.clearTimeout(timer.current);
    };
  }, [scope]);

  const copy = async (input: { text: string; success?: string }): Promise<void> => {
    const attempt = ++seq.current;
    window.clearTimeout(timer.current);
    setCopied(false);
    const ok = await utils.copyTextSafe({ text: input.text });
    if (attempt !== seq.current) return;
    if (!ok) {
      void message.warning('复制失败，当前环境无法写入剪贴板');
      return;
    }
    setCopied(true);
    if (input.success) void message.success(input.success);
    timer.current = window.setTimeout(() => setCopied(false), 1500);
  };
  return { copied, copy };
}
