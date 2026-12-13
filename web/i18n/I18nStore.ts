/**
 * 玄圭AI 前端统一国际化模块（Zustand 5 + 4 语种对照词典 + 零外部 i18n 依赖）。
 * 1. 语种管理：支持 `zh-CN` / `zh-TW` / `en-US` / `ja-JP` 切换，自动持久化至 localStorage 并同步 `<html lang>`。
 * 2. 词典真源：以 `[zh-CN, zh-TW, en-US, ja-JP]` 四元组单一真源维护全站多语言词条，缺失时自动回退简体中文。
 * 3. 导出与调用：提供 `useI18n()` Hook、非 React `translate()` 及 `SETTINGS_CATEGORY_KEY_MAP`，供 `App.tsx` 与设置页等全站视图复用。
 */
import * as react from 'react';
import * as zustand from 'zustand';
import * as storageUtils from '../utils/CommonUtils.ts';

//==========================================================
// 语种常量、下拉选项与四语种词典真源
//==========================================================

/** 前端支持的应用区域语言联合类型。 */
export type AppLocale = 'zh-CN' | 'zh-TW' | 'en-US' | 'ja-JP';

/** 浏览器 localStorage 持久化当前界面语言的固定键名。 */
export const LOCALE_STORAGE_KEY = 'jb:ui:locale:v1';

/** 缺省默认语言（简体中文）。 */
export const DEFAULT_LOCALE: AppLocale = 'zh-CN';

/** 语种代码到四元组下标的固定映射。 */
const LOCALE_INDEX: Readonly<Record<AppLocale, 0 | 1 | 2 | 3>> = { 'zh-CN': 0, 'zh-TW': 1, 'en-US': 2, 'ja-JP': 3 };

/** 单条界面语言下拉选项描述结构。 */
export interface LocaleOptionItem {
  readonly value: AppLocale;    /** 标准 BCP 47 区域语言代码 */
  readonly label: string;       /** 原生语言显示名称 */
}

/** 设置页与全站语言切换器统一使用的 4 语种选项清单。 */
export const LOCALE_OPTIONS: readonly LocaleOptionItem[] = [
  { value: 'zh-CN', label: '简体中文' }, { value: 'zh-TW', label: '繁體中文' },
  { value: 'en-US', label: 'English' }, { value: 'ja-JP', label: '日本語' },
];

/** 四语种对照词典真源：元组顺序固定为 `[zh-CN, zh-TW, en-US, ja-JP]`。 */
export const I18N_DICT = {
  'brand.name': ['玄圭AI', '玄圭AI', 'XuanGui AI', '玄圭AI'],
  'brand.short': ['XGAI', 'XGAI', 'XGAI', 'XGAI'],
  'brand.titlePattern': ['{brand}{version} · {health}', '{brand}{version} · {health}', '{brand}{version} · {health}',
    '{brand}{version} · {health}'],
  'health.statusAria': ['后端服务状态', '後端服務狀態', 'Backend service status', 'バックエンド稼働状態'],
  'health.online': ['在线', '線上', 'Online', 'オンライン'],
  'health.onlinePort': ['在线 :{port}', '線上 :{port}', 'Online :{port}', 'オンライン :{port}'],
  'health.offline': ['离线', '離線', 'Offline', 'オフライン'],
  'health.running': ['运行中', '運行中', 'Running', '稼働中'],
  'common.save': ['保存', '儲存', 'Save', '保存'],
  'common.cancel': ['取消', '取消', 'Cancel', 'キャンセル'],
  'common.confirm': ['确认', '確認', 'Confirm', '確定'],
  'common.delete': ['删除', '刪除', 'Delete', '削除'],
  'common.create': ['新建', '新增', 'New', '新規作成'],
  'common.refresh': ['刷新', '重新整理', 'Refresh', '更新'],
  'common.search': ['搜索', '搜尋', 'Search', '検索'],
  'common.ready': ['已就绪', '已就緒', 'Ready', '準備完了'],
  'common.chat': ['对话', '對話', 'Chat', 'チャット'],
  'common.canvas': ['画布', '畫布', 'Canvas', 'キャンバス'],
  'common.focusTasks': ['待聚焦任务', '待聚焦任務', 'Focus Tasks', 'フォーカス中タスク'],
  'common.reviewConfirm': ['审核确认', '審核確認', 'Review & Confirm', 'レビュー確認'],
  'common.autoApprove': ['自动放行', '自動放行', 'Auto-Approve', '自動承認'],
  'common.send': ['发送', '傳送', 'Send', '送信'],
  'common.loading': ['加载中…', '載入中…', 'Loading…', '読み込み中…'],
  'nav.mobileTopbarAria': ['移动端顶部导航栏', '行動端頂部導覽列', 'Mobile top navigation bar', 'モバイル上部ナビゲーション'],
  'nav.mobileMenuAria': ['打开导航抽屉', '開啟導覽抽屜', 'Open navigation drawer', 'ナビゲーションを開く'],
  'nav.mainRailAria': ['主功能导航栏', '主功能導覽列', 'Primary navigation', 'メインナビゲーション'],
  'nav.bots': ['机器人', '機器人', 'Bots', 'ボット'],
  'nav.botsTooltip': ['机器人对话流与思考网', '機器人對話流與思考網', 'Bot chat streams and thinking map', 'ボット対話フローと思考マップ'],
  'nav.workspace': ['工作区', '工作區', 'Workspace', 'ワークスペース'],
  'nav.workspaceTooltip': ['多工作区文件与树形对话工作台', '多工作區檔案與樹狀對話工作台', 'Multi-workspace files and tree chat workbench',
    'マルチワークスペースファイル＆ツリー対話'],
  'nav.checklist': ['工作清单', '工作清單', 'Checklist', 'チェックリスト'],
  'nav.checklistShort': ['清单', '清單', 'Tasks', 'タスク'],
  'nav.checklistTooltip': ['工作清单任务与人机进展工作台', '工作清單任務與人機進展工作台', 'Checklist tasks and human-AI progress',
    'チェックリストタスクと協働進捗'],
  'nav.knowledge': ['知识库', '知識庫', 'Knowledge', 'ナレッジ'],
  'nav.knowledgeTooltip': ['知识库正文沉淀与双链管理', '知識庫正文沉澱與雙鏈管理', 'Knowledge vault and backlink graph', 'ナレッジベースと双方向リンク管理'],
  'nav.modelTree': ['模型树', '模型樹', 'Model Tree', 'モデルツリー'],
  'nav.modelTreeTooltip': [
    '模型树因果画布、中转台提炼与第一性原理工作台（独立可插拔插件）',
    '模型樹因果畫布、中轉台提煉與第一性原理工作台（獨立可插拔外掛）',
    'Causal Model Tree canvas, transfer desk, and first-principles workbench (pluggable)',
    '因果モデルツリー・キャンバス＆中継ノート（独立プラグイン）',
  ],
  'nav.refresh': ['刷新', '重整', 'Refresh', '更新'],
  'nav.refreshAria': ['刷新并重载', '重新整理並重新載入', 'Refresh and reload', '更新して再読み込み'],
  'nav.refreshTooltip': ['刷新服务端配置、运行状态并重载页面', '重新整理服務端設定、運行狀態並重新載入頁面',
    'Reload server config, refresh status, and reload page', 'サーバー設定・状態を更新してページを再読み込み'],
  'nav.themeLightShort': ['护眼绿', '護眼綠', 'Green', 'グリーン'],
  'nav.themeLightTooltip': ['切换至低眩光护眼柔绿浅色模式', '切換至低眩光護眼柔綠淺色模式', 'Switch to low-glare eye-care sage green light mode',
    '目に優しいセージグリーンライトモードへ切替'],
  'nav.themeDarkShort': ['深色', '深色', 'Dark', 'ダーク'],
  'nav.themeDarkTooltip': ['切换至暗黑科技风', '切換至暗黑科技風', 'Switch to dark tech mode', 'ダークテックモードへ切替'],
  'nav.guide': ['引导', '引導', 'Guide', 'ガイド'],
  'nav.guideAria': ['交互式引导', '互動式引導', 'Interactive guide', 'インタラクティブガイド'],
  'nav.guideTooltip': ['打开交互式新手引导 ({done}/{total})', '開啟互動式新手引導 ({done}/{total})',
    'Open interactive quickstart guide ({done}/{total})', 'クイックスタートガイドを開く ({done}/{total})'],
  'nav.settings': ['设置', '設定', 'Settings', '設定'],
  'nav.settingsAria': ['系统设置', '系統設定', 'System settings', 'システム設定'],
  'nav.settingsTooltip': ['系统状态、伴生程序、模型思考档位与源码映射设置', '系統狀態、伴生程式、模型思考檔位與原始碼映射設定',
    'System status, plugins, model reasoning tiers, and dev mapping', 'システム状態・プラグイン・モデル推論・開発設定'],
  'settings.pageAria': ['系统设置', '系統設定', 'System settings', 'システム設定'],
  'settings.sidebarAria': ['设置导航', '設定導覽', 'Settings navigation', '設定ナビゲーション'],
  'settings.navGroupLabel': ['设置', '設定', 'Settings', '設定'],
  'settings.navAria': ['设置分类', '設定分類', 'Settings categories', '設定カテゴリ'],
  'settings.searchPlaceholder': ['搜索设置', '搜尋設定', 'Search settings', '設定を検索'],
  'settings.searchClearAria': ['清空搜索', '清除搜尋', 'Clear search', '検索をクリア'],
  'settings.searchEmpty': ['无匹配设置项', '無相符設定項目', 'No matching settings', '一致する設定がありません'],
  'settings.sync.connecting': ['连接同步流...', '連線同步流...', 'Connecting sync…', '同期接続中…'],
  'settings.sync.synced': ['已同步 config.yaml', '已同步 config.yaml', 'Synced config.yaml', 'config.yaml 同期済み'],
  'settings.sync.reconnecting': ['重连同步流...', '重連同步流...', 'Reconnecting sync…', '再接続中…'],
  'settings.sync.tooltip': ['配置版本 rev #{revision} · 外部编辑 config.yaml 自动同步',
    '設定版本 rev #{revision} · 外部編輯 config.yaml 自動同步', 'Config rev #{revision} · Auto-syncs external edits to config.yaml',
    '設定 rev #{revision} · config.yaml 外部変更同期'],
  'settings.reloadTooltip': ['手动重载 config.yaml', '手動重新載入 config.yaml', 'Reload config.yaml manually',
    'config.yaml を手動再読み込み'],
  'settings.cat.general.label': ['常规', '一般', 'General', '一般'],
  'settings.cat.general.desc': ['管理界面语言、外观主题、全局默认模型、运行态摘要与远端访问令牌。', '管理介面語言、外觀主題、全域預設模型、運行態摘要與遠端存取權杖。',
    'Manage language, theme, global default model, runtime summary, and remote token.',
    '表示言語、外観テーマ、既定モデル、稼働概要、リモートトークンを管理します。'],
  'settings.cat.general.kw': ['常规 语言 界面语言 language 主题 外观 深色 护眼 浅绿 默认模型 令牌 token 运行 端口',
    '一般 常规 語言 language 主題 深色 護眼 預設模型 權杖 token',
    'general language theme appearance dark light green default model token',
    '一般 言語 language テーマ ダーク グリーン 既定モデル トークン token'],
  'settings.cat.providers.label': ['供应商', '供應商', 'Providers', 'プロバイダー'],
  'settings.cat.providers.desc': [
    '查看 Antigravity（ACP / CLI）多账号 Claude 与 Gemini 实时额度及全部上游供应商。',
    '檢視 Antigravity（ACP / CLI）多帳號 Claude 與 Gemini 即時額度及全部上游供應商。',
    'Inspect Antigravity (ACP / CLI) multi-account Claude & Gemini live quotas and upstream providers.',
    'Antigravity（ACP / CLI）の Claude・Gemini リアルタイム枠と全プロバイダーを確認します。',
  ],
  'settings.cat.providers.kw': [
    '供应商 provider antigravity agy acp cli 额度 quota claude gemini 百炼 magpie',
    '供應商 provider antigravity agy acp cli 額度 quota claude gemini 百煉 magpie',
    'providers antigravity agy acp cli quota claude gemini magpie',
    'プロバイダー provider antigravity agy acp cli 枠 quota claude gemini',
  ],
  'settings.cat.models.label': ['模型', '模型', 'Models', 'モデル'],
  'settings.cat.models.desc': ['切换全局默认模型，查看供应商与思考档位支持。', '切換全域預設模型，檢視供應商與思考檔位支援。',
    'Switch the global default model and inspect providers and reasoning tiers.', '既定モデルの切り替えやプロバイダー・推論レベルを確認します。'],
  'settings.cat.models.kw': ['模型 供应商 provider 思考 档位 model reasoning', '模型 供應商 provider 思考 檔位 model reasoning',
    'models providers reasoning tiers thinking api', 'モデル プロバイダー provider 推論 レベル model'],
  'settings.cat.bots.label': ['机器人', '機器人', 'Bots', 'ボット'],
  'settings.cat.bots.desc': ['编辑机器人名称、模型与工作区，保存即写回 config.yaml。', '編輯機器人名稱、模型與工作區，儲存即寫回 config.yaml。',
    'Edit bot names, models, and workspaces; saves directly back to config.yaml.',
    'ボット名・モデル・ワークスペースを編集し config.yaml へ保存します。'],
  'settings.cat.bots.kw': ['机器人 bot 名称 工作区 workspace', '機器人 bot 名稱 工作區 workspace',
    'bots name model workspace relay feishu', 'ボット bot 名前 ワークスペース workspace'],
  'settings.cat.channels.label': ['渠道', '渠道', 'Channels', 'チャネル'],
  'settings.cat.channels.desc': ['控制飞书总开关与心跳超时，查看多应用实时在线状态。', '控制飛書總開關與心跳逾時，檢視多應用即時線上狀態。',
    'Control Feishu integration toggle, heartbeat timeout, and live app connections.',
    'Feishu 連携スイッチ、心拍タイムアウト、接続状態を確認します。'],
  'settings.cat.channels.kw': ['渠道 飞书 feishu 开关 心跳 channel', '渠道 飛書 feishu 開關 心跳 channel',
    'channels feishu websocket heartbeat switch', 'チャネル feishu スイッチ 心拍 channel'],
  'settings.cat.scheduler.label': ['定时巡检', '排程巡檢', 'Scheduler', 'スケジューラー'],
  'settings.cat.scheduler.desc': ['监控主动陪伴静默巡检与全部定时任务，支持启停与试跑。', '監控主動陪伴靜默巡檢與全部排程任務，支援啟停與試跑。',
    'Monitor proactive inspection and scheduled jobs; toggle, tune, or run immediately.',
    '巡回チェックや定期ジョブの監視・間隔変更・即時実行を行います。'],
  'settings.cat.scheduler.kw': ['定时 巡检 主动陪伴 试跑 scheduler cron job', '排程 巡檢 主動陪伴 試跑 scheduler cron job',
    'scheduler cron proactive inspection jobs interval', 'スケジューラー 巡回 ジョブ scheduler cron job'],
  'settings.cat.plugins.label': ['插件服务', '外掛服務', 'Plugins', 'プラグイン'],
  'settings.cat.plugins.desc': ['探活 Magpie、VGR 等外部插件服务与在线内核插件。', '探活 Magpie、VGR 等外部外掛服務與線上核心外掛。',
    'Probe Magpie, and VGR external services and inspect active kernel plugins.',
    'Magpie・VGR 外部サービス疎通と稼働中カーネルプラグインを表示します。'],
  'settings.cat.plugins.kw': ['插件 服务 magpie vgr plugin', '外掛 服務 magpie vgr plugin',
    'plugins services magpie vgr kernel', 'プラグイン サービス magpie vgr plugin'],
  'settings.cat.storage.label': ['存储', '儲存空間', 'Storage', 'ストレージ'],
  'settings.cat.storage.desc': ['查看 6 大核心数据目录、SQLite 数据库与三轨日志路径。', '檢視 6 大核心資料目錄、SQLite 資料庫與三軌日誌路徑。',
    'Inspect the 6 core data directories, SQLite database, and 3-track log paths.',
    '6つの主要データディレクトリ、SQLite DB、3系統ログのパスを確認します。'],
  'settings.cat.storage.kw': ['存储 目录 channels memory logs storage sqlite', '儲存 目錄 channels memory logs storage sqlite',
    'storage directories channels memory logs sqlite', 'ストレージ ディレクトリ channels memory logs sqlite'],
  'settings.cat.dev.label': ['开发', '開發', 'Developer', '開発'],
  'settings.cat.dev.desc': ['配置本机源码根目录与编辑器命令，保存即写回 config.yaml。', '設定本機原始碼根目錄與編輯器命令，儲存即寫回 config.yaml。',
    'Configure local source root directory and editor command; saves to config.yaml.',
    'ローカルソースディレクトリとエディタコマンドを config.yaml へ保存します。'],
  'settings.cat.dev.kw': ['开发 源码 编辑器 vscode dev source editor', '開發 原始碼 編輯器 vscode dev source editor',
    'dev source directory editor vscode mapping', '開発 ソース エディタ vscode dev source editor'],
  'settings.msg.externalUpdated': ['检测到 config.yaml 已更新，设置界面已自动同步', '偵測到 config.yaml 已更新，設定介面已自動同步',
    'Detected config.yaml update; settings synced automatically', 'config.yaml 更新を検出し自動同期しました'],
  'settings.msg.reloaded': ['已重读 config.yaml 并刷新全站运行态', '已重讀 config.yaml 並重新整理全站運行態',
    'Reloaded config.yaml and refreshed runtime state', 'config.yaml を再読み込みし状態を更新しました'],
  'settings.msg.reloadFailed': ['重载 config.yaml 失败', '重新載入 config.yaml 失敗', 'Failed to reload config.yaml',
    'config.yaml の再読み込みに失敗しました'],
  'settings.msg.generalSaved': ['已保存并无损写回 config.yaml', '已儲存並無損寫回 config.yaml',
    'Saved and written cleanly to config.yaml', '保存して config.yaml へ反映しました'],
  'settings.msg.generalSaveFailed': ['写回 config.yaml 失败', '寫回 config.yaml 失敗', 'Failed to write config.yaml',
    'config.yaml への保存に失敗しました'],
  'settings.msg.botSaved': ['机器人 {name} 已保存并写回 config.yaml', '機器人 {name} 已儲存並寫回 config.yaml',
    'Bot {name} saved and written to config.yaml', 'ボット {name} を保存し config.yaml へ反映しました'],
  'settings.msg.botSaveFailed': ['保存机器人配置失败', '儲存機器人設定失敗', 'Failed to save bot configuration', 'ボット設定の保存に失敗しました'],
  'settings.msg.jobPaused': ['已暂停', '已暫停', 'paused', '一時停止しました'],
  'settings.msg.jobEnabled': ['已启用', '已啟用', 'enabled', '有効化しました'],
  'settings.msg.jobStateChanged': ['定时任务「{name}」{state}', '排程任務「{name}」{state}', 'Scheduled job "{name}" {state}',
    '定期ジョブ「{name}」を{state}'],
  'settings.msg.jobToggleFailed': ['切换定时任务状态失败', '切換排程任務狀態失敗', 'Failed to toggle scheduled job', '定期ジョブ状態の切り替えに失敗しました'],
  'settings.msg.jobIntervalUpdated': ['「{name}」间隔已更新为每 {minutes} 分钟', '「{name}」間隔已更新為每 {minutes} 分鐘',
    'Updated "{name}" interval to every {minutes} min', '「{name}」の間隔を {minutes} 分ごとに更新しました'],
  'settings.msg.jobIntervalFailed': ['修改定时任务间隔失败', '修改排程任務間隔失敗', 'Failed to update job interval', 'ジョブ間隔の更新に失敗しました'],
  'settings.msg.jobTriggered': ['已触发「{name}」立即运行（会话 {sessionId}）', '已觸發「{name}」立即運行（工作階段 {sessionId}）',
    'Triggered "{name}" to run now (session {sessionId})', '「{name}」を即時実行しました（セッション {sessionId}）'],
  'settings.msg.jobRunFailed': ['触发定时任务运行失败', '觸發排程任務運行失敗', 'Failed to trigger scheduled job', '定期ジョブの実行に失敗しました'],
  'settings.msg.devSavedActive': ['已保存开发配置，源码映射已激活', '已儲存開發設定，原始碼映射已啟用',
    'Developer settings saved; source mapping active', '開発設定を保存しソースマッピングを有効化しました'],
  'settings.msg.devSaved': ['已保存开发配置并写回 config.yaml', '已儲存開發設定並寫回 config.yaml',
    'Developer settings saved to config.yaml', '開発設定を保存し config.yaml へ反映しました'],
  'settings.msg.devSaveFailed': ['保存开发配置失败', '儲存開發設定失敗', 'Failed to save developer settings', '開発設定の保存に失敗しました'],
  'settings.msg.tokenSaved': ['远端访问令牌已保存', '遠端存取權杖已儲存', 'Remote access token saved', 'リモートトークンを保存しました'],
  'settings.general.langSectionTitle': ['界面语言 / Language', '介面語言 / Language', 'Interface Language / 界面语言',
    '表示言語 / Language'],
  'settings.general.langSectionHint': ['即时切换全站显示语言并持久化到当前浏览器', '即時切換全站顯示語言並持久化至目前瀏覽器',
    'Switch UI language live and persist in this browser', '表示言語を即時に切り替えブラウザへ保存します'],
  'settings.general.langLabel': ['界面语言 / Language', '介面語言 / Language', 'Language / 界面语言', '表示言語 / Language'],
  'settings.general.langDesc': ['支持简体中文、繁體中文、English 与日本語，切换后零刷新即时生效', '支援简体中文、繁體中文、English 與日本語，切換後免重新整理即時生效',
    'Supports 简体中文, 繁體中文, English, and 日本語 with zero-reload switching', '简体中文・繁體中文・English・日本語をリロードなしで即時切替'],
  'settings.general.themeTitle': ['外观主题', '外觀主題', 'Appearance Theme', '外観テーマ'],
  'settings.general.themeHint': ['选择适合当前环境的配色方案，切换后自动持久化', '選擇適合目前環境的配色方案，切換後自動持久化',
    'Choose a color scheme for your environment; saved automatically', '作業環境に合わせた配色を選択（自動保存）'],
  'settings.general.themeDarkTitle': ['深色', '深色', 'Dark', 'ダーク'],
  'settings.general.themeDarkDesc': ['沉静低噪的深邃界面，适合长时间专注开发与对话', '沉靜低噪的深邃介面，適合長時間專注開發與對話',
    'Calm, low-noise dark workspace suited for extended focus and chat', '長時間の開発や対話に適した落ち着いた低ノイズのダーク画面'],
  'settings.general.themeLightTitle': ['护眼浅绿', '護眼淺綠', 'Eye-Care Sage Green', 'アイケアグリーン'],
  'settings.general.themeLightDesc': ['豆沙鼠尾草柔绿低眩光配色，缓解高亮度屏幕疲劳', '豆沙鼠尾草柔綠低眩光配色，緩解高亮度螢幕疲勞',
    'Low-glare soft sage green palette to reduce bright-screen eye strain', '低眩光の柔らかなセージグリーン配色で目の負担を軽減'],
  'settings.general.defaultSecTitle': ['默认配置与访问安全', '預設設定與存取安全', 'Defaults & Access Security', '既定設定とアクセス保護'],
  'settings.general.defaultModelTitle': ['全局默认模型', '全域預設模型', 'Global Default Model', 'グローバル既定モデル'],
  'settings.general.defaultModelDesc': ['未单独配置模型的机器人默认继承此模型，切换即无损写回 config.yaml',
    '未單獨設定模型的機器人預設繼承此模型，切換即無損寫回 config.yaml',
    'Bots without an explicit model inherit this; saves directly to config.yaml',
    '個別設定のないボットが継承するモデル（変更即 config.yaml 保存）'],
  'settings.general.defaultModelPh': ['选择全局默认模型', '選擇全域預設模型', 'Select global default model', 'グローバル既定モデルを選択'],
  'settings.general.tokenTitle': ['远端访问令牌', '遠端存取權杖', 'Remote Access Token', 'リモートアクセストークン'],
  'settings.general.tokenDesc': ['本机回环免填；局域网或公网访问时填写 server.token', '本機迴環免填；區域網路或公網存取時填寫 server.token',
    'Optional on localhost; enter server.token for LAN or public access', 'ローカルでは不要。LAN/外部アクセス時は server.token を入力'],
  'settings.general.tokenPh': ['输入 server.token', '輸入 server.token', 'Enter server.token', 'server.token を入力'],
  'settings.general.runtimeTitle': ['运行态摘要', '運行態摘要', 'Runtime Summary', '稼働サマリー'],
  'settings.general.serviceTitle': ['主服务状态', '主服務狀態', 'Core Service Status', 'メインサービス状態'],
  'settings.general.serviceDesc': ['内核版本与当前本地 HTTP 监听端口', '核心版本與目前本機 HTTP 監聽連接埠',
    'Kernel version and active local HTTP listening port', 'コアバージョンおよび現在のローカル HTTP 待機ポート'],
  'settings.general.dataDirRevTitle': ['实例目录与配置修订号', '執行個體目錄與設定修訂號', 'Data Directory & Config Revision',
    'データディレクトリ＆設定リビジョン'],
  'settings.general.dataDirRevDesc': ['config.yaml 每次热重载都会递增修订号并实时推送到界面', 'config.yaml 每次熱重載都會遞增修訂號並即時推送至介面',
    'Each config.yaml hot-reload increments the revision and pushes live', 'config.yaml のリロード毎にリビジョンが増加し即時通知されます'],
  'settings.models.defaultTitle': ['默认推理模型', '預設推理模型', 'Default Reasoning Model', '既定推論モデル'],
  'settings.models.defaultDesc': ['快捷切换默认模型并立即无损写回 config.yaml', '快速切換預設模型並立即無損寫回 config.yaml',
    'Quickly switch default model and save losslessly to config.yaml', '既定モデルを素早く切り替え config.yaml へ即時保存します'],
  'settings.models.defaultPh': ['选择默认模型', '選擇預設模型', 'Select default model', '既定モデルを選択'],
  'settings.models.providersTitle': ['模型供应商 ({count})', '模型供應商 ({count})', 'Model Providers ({count})',
    'プロバイダー ({count})'],
  'settings.models.providersAria': ['已配置供应商', '已設定供應商', 'Configured providers', '設定済みプロバイダー'],
  'settings.models.providersHint': ['脱敏展示 config.yaml 中已登记的上游协议、接口地址与密钥状态', '去敏展示 config.yaml 中已登記的上游協定、介面位址與金鑰狀態',
    'Masked upstream protocol, endpoint URL, and API key status from config.yaml',
    'config.yaml 登録済みのプロトコル・URL・APIキー状態（マスク表示）'],
  'settings.models.providersEmpty': ['暂无已配置模型供应商，请在 config.yaml 的 providers 段配置。',
    '暫無已設定模型供應商，請在 config.yaml 的 providers 區段設定。',
    'No model providers configured yet; add them under providers in config.yaml.',
    'プロバイダーが未設定です。config.yaml の providers を設定してください。'],
  'settings.models.defaultBaseUrl': ['(默认上游地址)', '(預設上游位址)', '(Default upstream URL)', '(既定のアップストリーム URL)'],
  'settings.models.listTitle': ['可用模型与思考档位 ({count})', '可用模型與思考檔位 ({count})',
    'Available Models & Reasoning Tiers ({count})', '利用可能モデルと推論レベル ({count})'],
  'settings.models.listAria': ['可用模型与思考档位', '可用模型與思考檔位', 'Available models & reasoning tiers', '利用可能モデルと推論レベル'],
  'settings.models.listHint': ['支持思考调节的模型默认自动启用最高档之下的次高档', '支援思考調節的模型預設自動啟用最高檔之下的次高檔',
    'Reasoning-capable models auto-enable the second-highest tier by default', '推論調整対応モデルは既定で最上位の1つ下のレベルを有効化します'],
  'settings.models.colModelId': ['模型标识', '模型識別碼', 'Model ID', 'モデル ID'],
  'settings.models.colProviderApi': ['供应商 / 协议', '供應商 / 協定', 'Provider / API', 'プロバイダー / API'],
  'settings.models.colReasoning': ['思考档位', '思考檔位', 'Reasoning Tiers', '推論レベル'],
  'settings.models.colDefaultTier': ['默认次高档', '預設次高檔', 'Default Tier', '既定レベル'],
  'settings.models.empty': ['暂无可用模型，请先在 config.yaml 配置供应商模型。', '暫無可用模型，請先在 config.yaml 設定供應商模型。',
    'No models available; configure provider models in config.yaml first.', '利用可能モデルがありません。config.yaml で設定してください。'],
  'settings.models.unsupported': ['不支持', '不支援', 'Unsupported', '非対応'],
  'settings.bots.empty': ['暂无已配置机器人条目。', '暫無已設定機器人項目。', 'No bots configured yet.', '設定済みのボットがありません。'],
  'settings.bots.aria': ['机器人 {name}', '機器人 {name}', 'Bot {name}', 'ボット {name}'],
  'settings.bots.relayLocal': ['本地直连执行', '本機直連執行', 'Local direct execution', 'ローカル直接実行'],
  'settings.bots.relayExternal': ['外置中继：{worker}', '外置中繼：{worker}', 'External relay: {worker}', '外部リレー：{worker}'],
  'settings.bots.feishuUnbound': ['未绑定飞书', '未綁定飛書', 'Feishu unbound', 'Feishu 未連携'],
  'settings.bots.feishuPrefix': ['飞书 {appId}', '飛書 {appId}', 'Feishu {appId}', 'Feishu {appId}'],
  'settings.bots.feishuDisabled': ['（停用）', '（停用）', ' (Disabled)', '（停止中）'],
  'settings.bots.nameTitle': ['名称', '名稱', 'Name', '名前'],
  'settings.bots.nameDesc': ['对话栏与外部渠道展示的机器人名称', '對話欄與外部渠道顯示的機器人名稱',
    'Display name shown in chat sidebar and external channels', 'チャット欄や外部チャネルで表示されるボット名'],
  'settings.bots.namePh': ['机器人名称', '機器人名稱', 'Bot name', 'ボット名'],
  'settings.bots.modelTitle': ['默认模型', '預設模型', 'Default Model', '既定モデル'],
  'settings.bots.modelDesc': ['留空则继承全局默认模型', '留空則繼承全域預設模型', 'Leave blank to inherit the global default model',
    '空欄の場合はグローバル既定モデルを継承します'],
  'settings.bots.modelPh': ['继承全局默认模型', '繼承全域預設模型', 'Inherit global default model', 'グローバル既定モデルを継承'],
  'settings.bots.wsTitle': ['默认工作区', '預設工作區', 'Default Workspace', '既定ワークスペース'],
  'settings.bots.wsDesc': ['工具读写与命令执行默认绑定的授权工作区', '工具讀寫與命令執行預設綁定的授權工作區',
    'Authorized workspace bound to tool file access and command execution', 'ツール入出力やコマンド実行に割り当てる承認済みワークスペース'],
  'settings.bots.parentTitle': ['归属父级机器人', '歸屬父級機器人', 'Parent Bot', '親ボット'],
  'settings.bots.parentDesc': ['单层子会话归属：主人经父级机器人可审计其记录，非主人仍严格隔离',
    '單層子工作階段歸屬：主人經父級機器人可稽核其記錄，非主人仍嚴格隔離',
    'Single-level child session: Master may audit via parent bot while guests stay isolated',
    '単層子セッション：マスターのみ親ボットから監査可能、外部ユーザーは完全隔離'],
  'settings.bots.parentNone': ['顶级独立机器人（无父级）', '頂級獨立機器人（無父級）', 'Top-level Bot (None)', 'トップレベル（親なし）'],
  'settings.bots.execMode': ['执行模式：{mode}', '執行模式：{mode}', 'Execution mode: {mode}', '実行モード：{mode}'],
  'settings.bots.reset': ['还原', '還原', 'Reset', '元に戻す'],
  'settings.bots.saveChanges': ['保存修改', '儲存變更', 'Save Changes', '変更を保存'],
  'settings.channels.feishuTitle': ['飞书渠道', '飛書渠道', 'Feishu Channel', 'Feishu チャネル'],
  'settings.channels.feishuHint': ['修改开关或心跳参数后会立即无损写回 config.yaml 并热重载', '修改開關或心跳參數後會立即無損寫回 config.yaml 並熱重載',
    'Toggle and heartbeat changes save to config.yaml and hot-reload immediately',
    'スイッチや心拍設定を変更すると即座に config.yaml へ反映されます'],
  'settings.channels.enableTitle': ['启用飞书渠道', '啟用飛書渠道', 'Enable Feishu Channel', 'Feishu チャネルを有効化'],
  'settings.channels.enableDesc': ['关闭后立即断开所有飞书 WebSocket 长连接，不再接收飞书入站消息', '關閉後立即斷開所有飛書 WebSocket 長連線，不再接收飛書入站訊息',
    'Disabling immediately closes all Feishu WebSocket links and stops inbound events',
    'オフにすると全 Feishu WebSocket 接続を切断し受信を停止します'],
  'settings.channels.pingTitle': ['长连接心跳超时', '長連線心跳逾時', 'WebSocket Heartbeat Timeout', '心拍タイムアウト'],
  'settings.channels.pingDesc': ['探测 WebSocket 假在线的超时阈值（3~120 秒，默认 10 秒）', '偵測 WebSocket 假線上的逾時閾值（3~120 秒，預設 10 秒）',
    'Timeout threshold to detect stale WebSocket links (3–120s, default 10s)',
    'WebSocket 無応答を検知するタイムアウト閾値（3〜120秒、既定10秒）'],
  'settings.channels.secUnit': ['秒', '秒', 's', '秒'],
  'settings.channels.appsTitle': ['飞书应用状态 ({count})', '飛書應用狀態 ({count})', 'Feishu App Status ({count})',
    'Feishu アプリ状態 ({count})'],
  'settings.channels.appsHint': ['当前在线 {online} / {total} 个应用长连接', '目前線上 {online} / {total} 個應用長連線',
    '{online} / {total} app long-connections currently online', '現在オンライン {online} / {total} アプリ接続中'],
  'settings.channels.refreshStatus': ['刷新状态', '重新整理狀態', 'Refresh Status', '状態更新'],
  'settings.channels.appsEmpty': ['暂无已挂载的飞书应用或飞书渠道插件未启用。', '暫無已掛載的飛書應用或飛書渠道外掛未啟用。',
    'No mounted Feishu apps, or Feishu channel plugin is disabled.', '接続済み Feishu アプリがないか、プラグインが無効です。'],
  'settings.channels.unnamedApp': ['未命名应用', '未命名應用', 'Unnamed App', '無名アプリ'],
  'settings.channels.noEvents': ['暂无事件', '暫無事件', 'No events yet', 'イベントなし'],
  'settings.channels.badgeDisabled': ['已停用', '已停用', 'Disabled', '停止中'],
  'settings.channels.badgeConnected': ['在线', '線上', 'Online', 'オンライン'],
  'settings.channels.badgeDisconnected': ['未连接', '未連線', 'Disconnected', '未接続'],
  'settings.channels.appStats': ['已处理 {processed} 条 · 重连 {reconnect} 次 · 最近事件 {lastTime}',
    '已處理 {processed} 則 · 重連 {reconnect} 次 · 最近事件 {lastTime}',
    'Processed {processed} · Reconnects {reconnect} · Last event {lastTime}',
    '処理 {processed} 件 · 再接続 {reconnect} 回 · 最新 {lastTime}'],
  'settings.channels.appErrorSuffix': [' · 异常：{error}', ' · 異常：{error}', ' · Error: {error}', ' · エラー：{error}'],
  'settings.scheduler.title': ['定时任务 ({count})', '排程任務 ({count})', 'Scheduled Jobs ({count})', '定期ジョブ ({count})'],
  'settings.scheduler.hint': ['当前运行中 {enabled} 项 · 间隔与开关实时生效，支持随时点击立即运行试跑',
    '目前運行中 {enabled} 項 · 間隔與開關即時生效，支援隨時點擊立即運行試跑',
    '{enabled} currently enabled · Changes take effect live; click Run Now to test',
    '稼働中 {enabled} 件 · 間隔とスイッチは即時反映、今すぐ実行でテスト可能'],
  'settings.scheduler.empty': ['暂无定时巡检任务，可在对话中创建或由系统注册。', '暫無排程巡檢任務，可在對話中建立或由系統註冊。',
    'No scheduled inspection jobs yet; create via chat or system registration.', '定期ジョブがありません。チャットまたはシステムから登録できます。'],
  'settings.scheduler.defaultBot': ['默认机器人', '預設機器人', 'Default bot', '既定ボット'],
  'settings.scheduler.defaultWs': ['默认工作区', '預設工作區', 'Default workspace', '既定ワークスペース'],
  'settings.scheduler.paused': ['已暂停', '已暫停', 'Paused', '停止中'],
  'settings.scheduler.running': ['运行中', '運行中', 'Running', '稼働中'],
  'settings.scheduler.neverRun': ['尚未运行', '尚未運行', 'Never run', '未実行'],
  'settings.scheduler.proactiveBadge': ['主动巡检', '主動巡檢', 'Proactive', '自律巡回'],
  'settings.scheduler.desc': ['机器人 {bot} · 工作区 {workspace} · 上次运行：{lastRun}',
    '機器人 {bot} · 工作區 {workspace} · 上次運行：{lastRun}', 'Bot {bot} · Workspace {workspace} · Last run: {lastRun}',
    'ボット {bot} · ワークスペース {workspace} · 前回実行：{lastRun}'],
  'settings.scheduler.everyPrefix': ['每', '每', 'Every', '毎'],
  'settings.scheduler.minuteUnit': ['分钟', '分鐘', 'min', '分'],
  'settings.scheduler.runNow': ['立即运行', '立即運行', 'Run Now', '今すぐ実行'],
  'settings.plugins.externalTitle': ['外部插件服务', '外部外掛服務', 'External Plugin Services', '外部プラグインサービス'],
  'settings.plugins.externalHint': ['已探活 {online} / {total} 项外部能力服务（Magpie / VGR）',
    '已探活 {online} / {total} 項外部能力服務（Magpie / VGR）',
    'Probed {online} / {total} external services (Magpie / VGR)',
    '疎通確認 {online} / {total} 外部サービス（Magpie / VGR）'],
  'settings.plugins.reprobe': ['重新探活', '重新探活', 'Re-probe', '再疎通確認'],
  'settings.plugins.noSummary': ['未返回探活说明', '未傳回探活說明', 'No probe summary returned', '説明なし'],
  'settings.plugins.kernelTitle': ['在线内核插件 ({count})', '線上核心外掛 ({count})', 'Active Kernel Plugins ({count})',
    '稼働中カーネルプラグイン ({count})'],
  'settings.plugins.kernelHint': ['当前主进程总线已挂载并运行的内置与扩展插件', '目前主進程匯流排已掛載並運行的內建與擴充外掛',
    'Built-in and extension plugins currently mounted on the main bus', 'メインバスにマウント済みの組み込み・拡張プラグイン'],
  'settings.plugins.kernelEmpty': ['尚未拉取到在线内核插件清单', '尚未拉取到線上核心外掛清單', 'Active kernel plugin list not loaded yet',
    'カーネルプラグイン一覧が未取得です'],
  'settings.storage.dirsTitle': ['核心数据目录', '核心資料目錄', 'Core Data Directories', '主要データディレクトリ'],
  'settings.storage.dirsHintPrefix': ['实例根目录', '執行個體根目錄', '6 standard directories under', 'インスタンスルート'],
  'settings.storage.dirsHintSuffix': ['下的 6 大标准功能目录', '下的 6 大標準功能目錄', 'instance root', '配下の 6 標準ディレクトリ'],
  'settings.storage.dir.channels': ['外部渠道凭证状态、飞书消息去重与连接缓存', '外部渠道憑證狀態、飛書訊息去重與連線快取',
    'Channel credential state, Feishu message dedup, and connection cache', '外部チャネル認証情報、Feishu メッセージ重複排除および接続キャッシュ'],
  'settings.storage.dir.memory': ['长期记忆索引、每日工作笔记与语义检索数据', '長期記憶索引、每日工作筆記與語意檢索資料',
    'Long-term memory index, daily work notes, and semantic search data', '長期記憶インデックス、日次ノート、セマンティック検索データ'],
  'settings.storage.dir.prompts': ['机器人人格提示词与会话提示词快照文件', '機器人人格提示詞與工作階段提示詞快照檔案',
    'Bot persona prompts and per-session prompt snapshots', 'ボット人格プロンプトおよびセッションスナップショット'],
  'settings.storage.dir.knowledge': ['原生知识库 Vault Markdown 文档与思维图谱', '原生知識庫 Vault Markdown 文件與思維圖譜',
    'Native Knowledge Vault Markdown documents and mind maps', 'ネイティブナレッジ Vault Markdown ドキュメントとマインドマップ'],
  'settings.storage.dir.logs': ['总线总日志、单会话轨迹切片与前端竖线日志', '匯流排總日誌、單工作階段軌跡切片與前端豎線日誌',
    'Main bus logs, session trace slices, and frontend telemetry logs', 'バス全体ログ、セッション別トレース、フロントエンドログ'],
  'settings.storage.dir.cache': ['临时上传附件、媒体文件与运行期可重建缓存', '暫存上傳附件、媒體檔案與運行期可重建快取',
    'Temporary uploaded attachments, media, and rebuildable caches', '一時アップロード添付ファイル、メディア、再構築可能キャッシュ'],
  'settings.storage.dir.d3runtime': ['可插拔离线语音（VAD/ASR）、MinerU 文档解析、Python 与 Strata 本地运行时',
    '可插拔離線語音（VAD/ASR）、MinerU 文件解析、Python 與 Strata 本機運行時',
    'Pluggable offline voice (VAD/ASR), MinerU doc parser, portable Python & Strata runtimes',
    'プラグイン式オフライン音声・MinerU 文書解析・Python・Strata ローカルランタイム'],
  'settings.storage.pathsTitle': ['数据库与三轨日志', '資料庫與三軌日誌', 'Database & 3-Track Logs', 'データベースと3系統ログ'],
  'settings.storage.pathsHint': ['SQLite 主数据库与可审计运行日志位置', 'SQLite 主資料庫與可稽核運行日誌位置',
    'SQLite primary database and auditable runtime log locations', 'SQLite メインDBおよび監査可能なランタイムログの保存先'],
  'settings.storage.sqliteTitle': ['SQLite 主数据库', 'SQLite 主資料庫', 'SQLite Primary Database', 'SQLite メインデータベース'],
  'settings.storage.sqliteDesc': ['会话、清单、定时任务与界面偏好持久化库', '工作階段、清單、排程任務與介面偏好持久化庫',
    'Persistent store for sessions, checklists, jobs, and UI preferences', 'セッション・チェックリスト・定期ジョブ・UI設定の永続化 DB'],
  'settings.storage.logRootTitle': ['日志根目录', '日誌根目錄', 'Log Root Directory', 'ログルートディレクトリ'],
  'settings.storage.logRootDesc': ['服务端与前端运行日志统一输出目录', '服務端與前端運行日誌統一輸出目錄',
    'Unified output directory for server and frontend logs', 'サーバーとフロントエンドの統合ログ出力先'],
  'settings.storage.busLogTitle': ['总线总日志', '匯流排總日誌', 'Main Bus Log', 'バス全体ログ'],
  'settings.storage.busLogDesc': ['当日全插件总线调用与模型事件日志', '當日全外掛匯流排呼叫與模型事件日誌',
    'Daily cross-plugin bus calls and model event log', '当日分の全プラグインバス呼び出しおよびモデルイベントログ'],
  'settings.storage.sessionLogTitle': ['单会话轨迹切片', '單工作階段軌跡切片', 'Session Trace Slice', 'セッション別トレース'],
  'settings.storage.sessionLogDesc': ['按 20 位会话编号独立落盘的执行轨迹日志', '依 20 位工作階段編號獨立落盤的執行軌跡日誌',
    'Isolated per-session execution trace keyed by 20-char session ID', '20桁セッション ID 単位で記録される実行トレースログ'],
  'settings.storage.sessionLogValue': ['logs/sessions/<20位id>.log', 'logs/sessions/<20位id>.log',
    'logs/sessions/<20-char-id>.log', 'logs/sessions/<20桁id>.log'],
  'settings.storage.webLogTitle': ['前端竖线日志', '前端豎線日誌', 'Frontend Track Log', 'フロントエンドログ'],
  'settings.storage.webLogDesc': ['界面交互动作、HTTP 通信与错误回传记录', '介面互動動作、HTTP 通訊與錯誤回傳記錄',
    'UI interaction actions, HTTP traffic, and reported errors', 'UI 操作履歴、HTTP 通信、エラーレポートの記録'],
  'settings.dev.title': ['本地源码映射', '本機原始碼映射', 'Local Source Mapping', 'ローカルソースマッピング'],
  'settings.dev.hint': ['命中有效源码目录后，执行轨迹中的相对 src/ 路径支持一键在编辑器打开；prompts/ 始终支持应用内预览',
    '命中有效原始碼目錄後，執行軌跡中的相對 src/ 路徑支援一鍵在編輯器開啟；prompts/ 始終預覽',
    'When mapped, relative src/ trace paths open in your editor; prompts/ always previews in-app',
    '有効なソース検出時、トレース内の src/ パスをエディタで直接開けます（prompts/ は常時プレビュー可）'],
  'settings.dev.statusTitle': ['映射状态', '映射狀態', 'Mapping Status', 'マッピング状態'],
  'settings.dev.statusDesc': ['由服务端实时探测 dev.source_dir 下是否存在有效源码', '由服務端即時偵測 dev.source_dir 下是否存在有效原始碼',
    'Server probes whether valid source files exist under dev.source_dir', 'dev.source_dir 配下の有効なソースをサーバーがリアルタイム検証します'],
  'settings.dev.statusUnmapped': ['未映射源码', '未映射原始碼', 'Unmapped', '未マッピング'],
  'settings.dev.statusMapped': ['源码已激活', '原始碼已啟用', 'Source Active', 'ソース有効'],
  'settings.dev.sourceDirTitle': ['源码根目录', '原始碼根目錄', 'Source Root Directory', 'ソースルートディレクトリ'],
  'settings.dev.sourceDirDesc': ['对应 config.yaml 的 dev.source_dir，留空按运行目录探测',
    '對應 config.yaml 的 dev.source_dir，留空依運行目錄偵測', 'Maps to dev.source_dir in config.yaml; leave blank to auto-detect',
    'config.yaml の dev.source_dir に対応（空欄時は自動検出）'],
  'settings.dev.sourceDirPh': ['例如本机源码仓根目录路径', '例如本機原始碼倉根目錄路徑', 'Path to local source repository root',
    'ローカルソースリポジトリのルートパス'],
  'settings.dev.editorPathTitle': ['编辑器命令', '編輯器命令', 'Editor Command', 'エディタコマンド'],
  'settings.dev.editorPathDesc': ['对应 config.yaml 的 dev.editor_path，如 code.cmd 或 code',
    '對應 config.yaml 的 dev.editor_path，如 code.cmd 或 code',
    'Maps to dev.editor_path in config.yaml (e.g. code.cmd or code)',
    'config.yaml の dev.editor_path に対応（例: code.cmd または code）'],
  'settings.dev.saveHint': ['点击保存将无损写回 config.yaml 并立即刷新源码可用态', '點擊儲存將無損寫回 config.yaml 並立即重新整理原始碼可用態',
    'Click Save to write back to config.yaml and refresh source availability',
    '保存すると config.yaml へ反映し、ソース利用可能状態を即時更新します'],
  'settings.dev.saveConfig': ['保存配置', '儲存設定', 'Save Config', '設定を保存'],
} as const satisfies Record<string, readonly [string, string, string, string]>;

//==========================================================
// 翻译键类型、设置分类映射与 Zustand Store
//==========================================================

/** 全部受控的国际化翻译键名联合类型。 */
export type I18nKey = keyof typeof I18N_DICT;

/** 翻译变量插值键值对字典类型。 */
export type I18nVars = Readonly<Record<string, string | number>>;

/** 设置页 8 大分类 ID 到国际化词条键的三元组映射表。 */
export const SETTINGS_CATEGORY_KEY_MAP: Readonly<
  Record<
    'general' | 'providers' | 'models' | 'bots' | 'channels' | 'scheduler' | 'plugins' | 'storage' | 'dev',
    { readonly label: I18nKey; readonly desc: I18nKey; readonly kw: I18nKey }
  >
> = {
  general: { label: 'settings.cat.general.label', desc: 'settings.cat.general.desc', kw: 'settings.cat.general.kw' },
  providers: {
    label: 'settings.cat.providers.label', desc: 'settings.cat.providers.desc', kw: 'settings.cat.providers.kw',
  },
  models: { label: 'settings.cat.models.label', desc: 'settings.cat.models.desc', kw: 'settings.cat.models.kw' },
  bots: { label: 'settings.cat.bots.label', desc: 'settings.cat.bots.desc', kw: 'settings.cat.bots.kw' },
  channels: {
    label: 'settings.cat.channels.label', desc: 'settings.cat.channels.desc', kw: 'settings.cat.channels.kw',
  },
  scheduler: {
    label: 'settings.cat.scheduler.label', desc: 'settings.cat.scheduler.desc', kw: 'settings.cat.scheduler.kw',
  },
  plugins: { label: 'settings.cat.plugins.label', desc: 'settings.cat.plugins.desc', kw: 'settings.cat.plugins.kw' },
  storage: { label: 'settings.cat.storage.label', desc: 'settings.cat.storage.desc', kw: 'settings.cat.storage.kw' },
  dev: { label: 'settings.cat.dev.label', desc: 'settings.cat.dev.desc', kw: 'settings.cat.dev.kw' },
};

/** 国际化全局状态切片契约。 */
export interface I18nStoreState {
  readonly locale: AppLocale;                          /** 当前激活的区域语言代码 */
  readonly setLocale: (nextLocale: AppLocale) => void; /** 切换界面语言并持久化 */
}

/** 将未知来源的语言值规整为合法 AppLocale，不合法时回落简体中文。 */
export function normalizeAppLocale(raw: unknown): AppLocale {
  if (raw === 'zh-CN' || raw === 'zh-TW' || raw === 'en-US' || raw === 'ja-JP') return raw;
  return DEFAULT_LOCALE;
}

/** 同步更新 HTML 根元素的 lang 属性，保障无障碍朗读与排版策略一致。 */
function applyLocaleToDom(locale: AppLocale): void {
  if (typeof document !== 'undefined' && document.documentElement !== null) document.documentElement.lang = locale;
}

/** 启动期读取本地持久化语言偏好并立即应用到根 DOM。 */
function loadInitialLocale(): AppLocale {
  const cached = storageUtils.readStorageString({ key: LOCALE_STORAGE_KEY, fallback: DEFAULT_LOCALE });
  const resolved = normalizeAppLocale(cached);
  applyLocaleToDom(resolved);
  return resolved;
}

/** 按指定语种查找词条并执行 `{name}` 占位符插值，缺失时安全回退简体中文。 */
export function translateForLocale(locale: AppLocale, key: I18nKey, vars?: I18nVars): string {
  const row = I18N_DICT[key];
  const template: string = row[LOCALE_INDEX[locale]] || row[0];
  if (vars === undefined) return template;
  return template.replace(/\{(\w+)\}/gu, (fullMatch, varName: string) => {
    const val = vars[varName];
    return val !== undefined ? String(val) : fullMatch;
  });
}

/** 全局国际化 Zustand 5 Store 实例。 */
export const useI18nStore = zustand.create<I18nStoreState>((set, get) => ({
  locale: loadInitialLocale(),
  /** 切换当前界面语言，同步更新 localStorage 与根元素 lang 属性。 */
  setLocale(nextLocale): void {
    const resolved = normalizeAppLocale(nextLocale);
    if (get().locale === resolved) return;
    applyLocaleToDom(resolved);
    storageUtils.writeStorageString({ key: LOCALE_STORAGE_KEY, value: resolved });
    set({ locale: resolved });
  },
}));

/** 非 React 模块（Store / 工具函数）直接读取当前语言并执行词条翻译。 */
export function translate(key: I18nKey, vars?: I18nVars): string {
  return translateForLocale(useI18nStore.getState().locale, key, vars);
}

/** React 组件多语言消费 Hook：订阅当前语言变化并在切换时零刷新重绘界面。 */
export function useI18n(): {
  readonly locale: AppLocale;                               /** 当前激活语种 */
  readonly setLocale: (nextLocale: AppLocale) => void;      /** 切换语种回调 */
  readonly t: (key: I18nKey, vars?: I18nVars) => string;    /** 词条翻译函数 */
} {
  const locale = useI18nStore((state) => state.locale);
  const setLocale = useI18nStore((state) => state.setLocale);
  const t = react.useCallback(
    (key: I18nKey, vars?: I18nVars): string => translateForLocale(locale, key, vars), [locale],
  );
  return { locale, setLocale, t };
}
