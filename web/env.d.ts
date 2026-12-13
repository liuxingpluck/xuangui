/**
 * 前端样式资源模块类型声明：允许在 TypeScript 入口中引入编译期处理的 Sass 样式表。
 */
declare module '*.scss' {
  const styleRef: string;
  export default styleRef;
}

declare module '*.png' {
  const imageUrl: string;
  export default imageUrl;
}
