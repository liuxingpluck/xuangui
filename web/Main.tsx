/**
 * 积木 AI 桌面端浏览器启动入口。
 * 1. 核心职责：引入全局 Sass 样式表并将 React 19 根组件 App 挂载至 #root 节点。
 * 2. 协作模块：由 web/index.html 加载，委托 web/App.tsx 承载完整应用外壳。
 */
import * as reactDomClient from 'react-dom/client';
import * as appMod from './App.tsx';
import './styles/main.scss';

// 查找宿主容器节点并挂载 React 根应用
const rootEl = document.getElementById('root');
if (rootEl !== null) {
  const reactRoot = reactDomClient.createRoot(rootEl);
  reactRoot.render(<appMod.App />);
}
