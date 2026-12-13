/**
 * 积木 AI 工作区安全相对文件浏览器抽屉组件（WorkspaceFilesDrawer）：
 * 1. 展示受控过滤后的相对目录与文件清单，支持逐级下钻与返回上级，严禁暴露宿主机绝对路径；
 * 2. 文件尺寸格式化统一复用 web/utils/CommonUtils.ts；
 * 3. 挂载方：WorkspacesView.tsx、MobileWorkspacesView.tsx。
 */
import {
  ArrowLeftOutlined, FileTextOutlined, FolderOpenOutlined, FolderOutlined, ReloadOutlined,
} from '@ant-design/icons';
import { Alert, Button, Drawer, Spin } from 'antd';
import { useMemo, type JSX } from 'react';
import { useWorkspaceStore } from '../../stores/WorkspaceStore.ts';
import { formatFileSize } from '../../utils/CommonUtils.ts';

//==========================================================
// 1. 工作区安全相对文件浏览器抽屉组件
//==========================================================

/** 渲染右侧「工作区文件」安全相对目录浏览抽屉。 */
export function WorkspaceFilesDrawer(props?: { readonly fullWidth?: boolean }): JSX.Element {
  // 1. 订阅工作区文件浏览状态并拆分当前相对路径面包屑段
  const {
    filesDrawerOpen: open, selectedWorkspaceId, workspaces, filesPath, filesEntries, filesTruncated,
    loadingFiles, filesError, closeFilesDrawer, loadWorkspaceFiles,
  } = useWorkspaceStore();

  const wsTitle = useMemo(
    () => workspaces.find((it) => it.id === selectedWorkspaceId)?.name ?? selectedWorkspaceId,
    [workspaces, selectedWorkspaceId],
  );
  const segments = useMemo(() => {
    if (filesPath === '.' || filesPath.trim().length === 0) return [];
    return filesPath.split('/').filter((s) => s.length > 0);
  }, [filesPath]);


  // 2. 定义下钻、返回上级与抽屉顶栏节点
  /** 跳转到当前工作区下的指定相对目录并加载条目。 */
  const navigateTo = (subPath: string): void => {
    if (selectedWorkspaceId.length === 0 || loadingFiles) return;
    void loadWorkspaceFiles({ workspaceId: selectedWorkspaceId, subPath, silent: false });
  };

  const handleGoUp = (): void => {
    const up = segments.length <= 1 ? '.' : segments.slice(0, -1).join('/');
    navigateTo(up);
  };
  const drawerSize = props?.fullWidth === true ? '100%' : 480;
  const titleNode = (
    <div className="jb-ws-files__head">
      <FolderOpenOutlined className="jb-icon-cyan" /><span>工作区文件 · {wsTitle}</span>
    </div>
  );

  const refreshBtn = (
    <Button size="small" icon={<ReloadOutlined />} loading={loadingFiles}
      onClick={() => navigateTo(filesPath)}>刷新</Button>
  );


  // 3. 渲染右侧抽屉、面包屑路径导航与安全相对条目列表
  return (
    <Drawer title={titleNode} placement="right" size={drawerSize} open={open}
      onClose={closeFilesDrawer} extra={refreshBtn}>
      <div className="jb-ws-files">
        <div className="jb-ws-files__nav">
          <Button size="small" icon={<ArrowLeftOutlined />} disabled={segments.length === 0 || loadingFiles}
            onClick={handleGoUp}>上级</Button>
          <div className="jb-ws-files__crumbs">
            <button type="button" className="jb-ws-files__crumb" disabled={loadingFiles}
              onClick={() => navigateTo('.')}>根目录</button>
            {segments.map((seg, idx) => {
              const targetRel = segments.slice(0, idx + 1).join('/');
              return (
                <span key={targetRel} className="jb-ws-files__crumb-wrap">
                  <span className="jb-ws-files__sep">/</span>
                  <button type="button" className="jb-ws-files__crumb" disabled={loadingFiles}
                    onClick={() => navigateTo(targetRel)}>{seg}</button>
                </span>
              );
            })}
          </div>
        </div>

        {filesError.length > 0 && <Alert type="error" showIcon message={filesError} />}
        {filesTruncated && (
          <Alert type="info" showIcon message="目录条目已达单次展示上限（200 项），仅展示前 200 条安全条目。" />
        )}
        {loadingFiles && filesEntries.length === 0 && (
          <div className="jb-pending-card"><Spin size="small" /><span>正在读取安全相对目录…</span></div>
        )}
        {!loadingFiles && filesError.length === 0 && filesEntries.length === 0 && (
          <div className="jb-empty-hint">当前工作区目录为空（已自动过滤敏感文件与符号链接）。</div>
        )}

        {filesEntries.length > 0 && (
          <div className="jb-ws-files__list" role="list" aria-label="工作区文件列表">
            {filesEntries.map((entry) => {
              if (entry.kind === 'dir') {
                return (
                  <button key={entry.relPath} type="button" className="jb-ws-file-row jb-ws-file-row--dir"
                    disabled={loadingFiles} onClick={() => navigateTo(entry.relPath)}>
                    <span className="jb-ws-file-row__main">
                      <FolderOutlined className="jb-ws-file-row__dir-icon" />
                      <span className="jb-ws-file-row__name">{entry.name}/</span>
                    </span>
                    <span className="jb-ws-file-row__meta">目录</span>
                  </button>
                );
              }
              return (
                <div key={entry.relPath} className="jb-ws-file-row">
                  <span className="jb-ws-file-row__main">
                    <FileTextOutlined className="jb-ws-file-row__file-icon" />
                    <span className="jb-ws-file-row__name" title={entry.relPath}>{entry.name}</span>
                  </span>
                  <span className="jb-ws-file-row__meta">{formatFileSize({ bytes: entry.size })}</span>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </Drawer>
  );
}
