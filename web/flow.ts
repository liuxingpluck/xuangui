/** 玄圭AI 网页流程。桌面和手机共用这些入口。 */
// ======================================= A  登录、首屏与退出 =======================================
export { useAppStartup, loadInitialAppData, loadCatalog } from './flow/A1_Main.ts';


// ======================================= B  聊天、轮询与停止 =======================================
export { useChatStore, switchActiveBot, type ChatStoreState, type ChatTypingMember } from './flow/B1_Chat.ts';
export {
  sendWorkspaceMessage, useWorkspaceSender, stopWorkspaceSession, useWorkspaceSessionDetail, type OptimisticUserTurn,
} from './flow/B2_Workspace.ts';


// ======================================= C  开麦、接收语音和停麦 =======================================
export { useVoiceInput } from './flow/C1_Voice.ts';
