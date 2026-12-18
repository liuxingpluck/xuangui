/** 玄圭AI 服务端流程总入口。外部从这里进入，流程内部按文件直连，避免循环加载。 */
// ======================================= A  启动、渠道开关与停机 =======================================
export { createApp, DEFAULT_DATA_DIR, APP_MANIFEST } from './flow/A1_Main.ts';
export { loadChannel as loadHttp } from './flow/A2_Http.ts';
export { loadChannel as loadFeishu } from './flow/A3_Feishu.ts';


// ======================================= B  收件、会话、推理与模型 =======================================
export { 接收渠道消息 } from './flow/B1_Message.ts';
export { decideTopicSessionRoute } from './flow/B1_TopicRouter.ts'; // 同题续接、异题并发
export { Session, 恢复会话, createFlowSession, 追加并运行, 后台运行 } from './flow/B2_Session.ts';
export { runTurn } from './flow/B3_Turn.ts';
export { 按需压缩上下文 } from './flow/B4_Summary.ts';
export { ModelFlow } from './flow/B5_Model.ts';


// ======================================= C  子会话、工作区与群聊 =======================================
export { 创建并等待工作子会话, runStopSession, runAppendToSession } from './flow/C1_WorkSession.ts';
export { startOrForkSession } from './flow/C2_Workspace.ts';
export type * as GroupFlow from './flow/C3_Group.ts'; // 群成员派发与互聊上限


// ======================================= D  各渠道如何触发对话与交付回复 =======================================
// 可选渠道仅导出类型。运行时由 A2、A3 装配的渠道直接接入，关闭时不导入 SDK 和路由。
export type * as HttpFlow from './flow/D1_Http.ts';        // 新消息、续聊与手动停止
export type * as FeishuFlow from './flow/D2_Feishu.ts';    // 飞书入站、去重与尾条回复
export { 执行语音动作 } from './flow/D3_Voice.ts';
export type * as RelayFlow from './flow/D4_Relay.ts'; // 中继回执和多渠道投递
export { runCliMessage } from './flow/D5_Cli.ts';
export type * as ExternalAIFlow from './flow/D6_ExternalAI.ts'; // 外部 AI 推送、清单和回写


// ======================================= E  定时任务、客户回复与随听同步 =======================================
export { scanDueJobs, triggerJobNow } from './flow/E1_Scheduler.ts';
export type * as AgentReplyFlow from './flow/E2_AgentReply.ts';    // 客户隔离、限时执行、审核、落盘
export type * as EarSyncFlow from './flow/E3_EarSync.ts';          // 保存设置、定时同步与归档
