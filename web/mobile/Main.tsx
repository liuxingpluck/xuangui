/**
 * 积木 AI 独立手机端浏览器启动入口。
 * 1. 核心职责：引入手机端独立 Sass 主样式表，并将 React 19 根组件 `App` 挂载至 `#root` 容器。
 * 2. 协作模块：由 `web/mobile/index.html` 加载，委托 `web/mobile/App.tsx` 装配移动外壳。
 */
import * as reactDomClient from 'react-dom/client';
import * as appMod from './App.tsx';
import './styles/main.scss';

// 查找宿主容器节点并挂载移动端 React 根应用
const rootEl = document.getElementById('root');
if (rootEl !== null) {
  const reactRoot = reactDomClient.createRoot(rootEl);
  reactRoot.render(<appMod.App />);
}
