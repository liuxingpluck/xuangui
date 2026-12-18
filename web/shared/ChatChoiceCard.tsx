/**
 * 积木 AI 聊天内嵌交互式「选项卡片」组件（`ChatChoiceCard`）：
 * 1. 解析 Markdown `options` / `choices` JSON 围栏，支持单选与多选、默认预选首项及补充说明输入；
 * 2. 配置 `relayWorker` 时直发 `POST ./api/relay/inbox` 并刷新消息流，否则直接经 `useChatStore` 发送消息；
 * 3. JSON 不合法或缺少有效题目时安全回退为普通代码块，绝不抛错。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import * as httpBase from '../core/HttpBase.ts';
import { useChatStore } from '../flow.ts';
import * as botStoreMod from '../stores/BotStore.ts';
import * as commonUtils from '../utils/CommonUtils.ts';


// ======================================= 选项卡片契约与 JSON 安全解析 =======================================

interface ChoiceQuestionSpec {
  readonly id: string; readonly question: string; readonly multiple: boolean; readonly options: readonly string[];
}
interface ChoiceCardSpec {
  readonly title: string; readonly relayWorker: string; readonly botId: string;
  readonly questions: readonly ChoiceQuestionSpec[];
}

function parseChoiceCardSpec(rawCode: string): ChoiceCardSpec | undefined {
  let parsed: unknown;
  try { parsed = JSON.parse(rawCode.trim()); } catch { return undefined; }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
  const rec = parsed as Record<string, unknown>;
  if (!Array.isArray(rec.questions) || rec.questions.length === 0) return undefined;

  const questions: ChoiceQuestionSpec[] = [];
  rec.questions.forEach((item, idx) => {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) return;
    const qRec = item as Record<string, unknown>;
    const question = typeof qRec.question === 'string' ? qRec.question.trim() : '';
    const options = httpBase.asStrArr(qRec.options);
    if (!question || options.length === 0) return;
    const id = typeof qRec.id === 'string' && qRec.id.trim() ? qRec.id.trim() : `q${String(idx + 1)}`;
    questions.push({ id, question, multiple: qRec.multiple === true, options });
  });
  if (questions.length === 0) return undefined;
  return {
    title: httpBase.asTrim(rec.title, '请确认以下选项'),
    relayWorker: httpBase.asTrim(rec.relayWorker),
    botId: httpBase.asTrim(rec.botId),
    questions,
  };
}

function buildInitialSelection(questions: readonly ChoiceQuestionSpec[]): Record<string, readonly string[]> {
  const init: Record<string, readonly string[]> = {};
  for (const q of questions) init[q.id] = q.options[0] ? [q.options[0]] : [];
  return init;
}


// ======================================= 交互式选项卡片渲染与提交流程 =======================================

function ChatChoiceCardBody(props: { readonly spec: ChoiceCardSpec; readonly sessionId?: string }): react.JSX.Element {
  const { message: antdMsg } = antd.App.useApp();
  const [selected, setSelected] = react.useState<Record<string, readonly string[]>>(
    () => buildInitialSelection(props.spec.questions),
  );
  const [note, setNote] = react.useState('');
  const [submitting, setSubmitting] = react.useState(false);
  const [submitted, setSubmitted] = react.useState(false);

  const toggleOption = (q: ChoiceQuestionSpec, opt: string): void => {
    if (submitted || submitting) return;
    setSelected((prev) => {
      const cur = prev[q.id] ?? [];
      if (!q.multiple) return { ...prev, [q.id]: [opt] };
      const exists = cur.includes(opt);
      const next = exists ? cur.filter((x) => x !== opt) : [...cur, opt];
      return { ...prev, [q.id]: next };
    });
  };

  const handleSubmit = async (): Promise<void> => {
    if (submitted || submitting) return;
    const lines = ['【已确认选项】'];
    props.spec.questions.forEach((q, idx) => {
      const chosen = selected[q.id] ?? [];
      const ans = chosen.length > 0 ? chosen.join('、') : '未选择';
      const cleanQ = q.question.replace(/^\d+[.、]\s*/u, '');
      lines.push(`${String(idx + 1)}. ${cleanQ} → ${ans}`);
    });
    const cleanNote = note.trim();
    if (cleanNote) lines.push(`补充说明：${cleanNote}`);
    const text = lines.join('\n');

    const chatState = useChatStore.getState();
    const botState = botStoreMod.useBotStore.getState();
    const targetBotId = props.spec.botId || chatState.activeBotId || botState.selectedBotId || 'assistant';

    setSubmitting(true);
    try {
      if (props.spec.relayWorker) {
        await httpBase.requestJson({
          path: './api/relay/inbox', method: 'POST', reason: '提交交互式选项卡片至中继收件箱',
          body: {
            workerId: props.spec.relayWorker, botId: targetBotId,
            sessionId: props.sessionId?.trim() || undefined,
            sourceChannel: 'web', defaultChannels: ['web'], text,
          },
        });
        const currentChat = useChatStore.getState();
        const selectedId = botStoreMod.useBotStore.getState().selectedBotId;
        if (selectedId === targetBotId && currentChat.activeBotId === targetBotId) {
          await currentChat.loadBotMessages({ botId: targetBotId, silent: true });
        }
      } else {
        const botName = botStoreMod.getBotOrGroupName({
          bots: botState.bots, groups: botState.groups, targetId: targetBotId, fallback: targetBotId,
        });
        const accepted = await chatState.sendMessage({ botId: targetBotId, botName, text });
        if (!accepted) throw new Error('提交失败，请重试');
      }
      setSubmitted(true);
      void antdMsg.success('已确认并提交你的选择');
    } catch (err: unknown) {
      void antdMsg.error(commonUtils.extractErrorMessage({ err, fallback: '提交选择失败' }));
    } finally { setSubmitting(false); }
  };

  return (
    <div className="jb-choice-card" data-submitted={submitted} onClick={(ev) => ev.stopPropagation()}>
      <div className="jb-choice-card__head">
        <span className="jb-choice-card__title"><antdIcons.FormOutlined /><span>{props.spec.title}</span></span>
        {submitted && <span className="jb-choice-card__done"><antdIcons.CheckCircleOutlined />已提交</span>}</div>
      <div className="jb-choice-card__list">
        {props.spec.questions.map((q) => {
          const picked = selected[q.id] ?? [];
          return (
            <div key={q.id} className="jb-choice-card__q">
              <div className="jb-choice-card__q-title">
                <span>{q.question}</span>
                {q.multiple && <span className="jb-choice-card__multi">多选</span>}</div>
              <div className="jb-choice-card__opts">
                {q.options.map((opt) => {
                  const active = picked.includes(opt);
                  return (
                    <button key={opt} type="button" className="jb-choice-card__opt" data-selected={active}
                      disabled={submitted || submitting} onClick={() => toggleOption(q, opt)}>
                      <span className="jb-choice-card__dot" aria-hidden="true">
                        {active && <antdIcons.CheckOutlined />}</span>
                      <span className="jb-choice-card__opt-text">{opt}</span></button>
                  );
                })}</div></div>
          );
        })}</div>
      <div className="jb-choice-card__foot">
        <antd.Input size="small" className="jb-choice-card__note" placeholder="补充说明（可不填）"
          value={note} disabled={submitted || submitting} onChange={(e) => setNote(e.target.value)} />
        <antd.Button type="primary" size="small" loading={submitting} disabled={submitted}
          icon={<antdIcons.CheckOutlined />} onClick={() => void handleSubmit()}>
          {submitted ? '已提交选择' : '确认选择并提交'}</antd.Button></div></div>
  );
}

/** 渲染聊天内嵌可点击交互式「选项卡片」（JSON 不合法时自动回退代码块）。 */
export function ChatChoiceCard(props: { readonly rawCode: string; readonly sessionId?: string }): react.JSX.Element {
  const spec = react.useMemo(() => parseChoiceCardSpec(props.rawCode), [props.rawCode]);
  if (!spec) {
    return (
      <div className="jb-pre-wrap" onClick={(ev) => ev.stopPropagation()}>
        <pre><code>{props.rawCode}</code></pre></div>
    );
  }
  return <ChatChoiceCardBody spec={spec} sessionId={props.sessionId} />;
}
