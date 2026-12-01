export default {
  // 2026-12-01：项目代码不在 src/ 下（App.tsx / components/ / services/ 都在根），
  // 原来的 './src/**/*' 扫不到大部分 class，本地构建时必须补全，否则样式会缺。
  content: [
    './index.html',
    './*.{ts,tsx}',
    './components/**/*.{ts,tsx}',
    './services/**/*.{ts,tsx}',
    './src/**/*.{ts,tsx}',
  ],
  theme: {
    extend: {},
  },
  plugins: [],
}
