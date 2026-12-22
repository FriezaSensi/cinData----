# 项目规则

## 每次修改都要更新版本号

只要改动了本项目的任何代码或配置，结束前必须把版本号的补丁位 +1（例如 1.4.12 → 1.4.13），以下三处必须同步、保持一致：

- `manifest.json` → `"version"`
- `package.json` → `"version"`
- `src/background.js` → `const MMVC_VERSION = '…'`

设置结构版本 `src/lib/config.js` 里的 `SCHEMA` 只在存储结构真正变化、需要迁移时才升，不跟随版本号自动变。

## 操作结束后要点「确认」

点选 / 拖动等操作完成后，必须再点验证组件里的「确认 / 确定 / 提交」按钮（统一走 `src/background.js` 的 `clickConfirm`）。新增任何点击或拖动执行路径时，也要在操作结束后调用它。
