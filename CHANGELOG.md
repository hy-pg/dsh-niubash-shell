# Changelog

## 0.1.1

首个公开版本。0.1.0 只存在于本地，从未发布到 npm。

### 修复

- **`files` 漏掉 `bin/`（发布阻塞）。** `lib/workspace-preparation.js` 用
  `import.meta.url` 解析 `bin/prepare-workspace.ps1` 与 `bin/workspace-acl.ps1`，
  而这两个脚本不在 `files` 里，npm 不会打包。装到用户机器后
  `workspace-write` 模式下**每一次调用**都会在准备阶段失败并报
  `DSH workspace preparation failed`；`danger-full-access` 不受影响，所以在默认
  模式下做的冒烟测试发现不了。
- **删掉 `runtime/win32-x64/provenance.json`。** 这是 dsh-ops 0.5.5 的
  `dsh-ops-worker.exe` 回执，本插件没有任何代码读它。留在包里会被误读成
  “这个包还带了一个 native worker”。
- 版本号从 0.1.0 提到 0.1.1，避免和本地已存在的 0.1.0 目录安装混淆。

### 新增

- `LICENSE`（MIT）。`package.json` 之前声明了 MIT 却没有许可证正文，载荷
  自带的 `licenses/` 只覆盖第三方组件。
- `scripts/verify.mjs` + `prepublishOnly` 门禁。发布前强制检查：
  `files` 是否覆盖 `lib`/`runtime`/`bin`/`cordis.patch.yml`/`README.md`/`LICENSE`、
  列出的路径是否真实存在、载荷是否逐字节匹配编译清单、`lib/index.js` 是否能
  真正 import 出 `apply()`、插件名是否与包名一致。`--strict` 额外拒绝脏工作树。
- `repository` / `homepage` / `bugs` / `author` / `engines.dsh`。缺 `engines.dsh`
  时 DSH 插件市场无法判断宿主兼容性；其余字段决定 npm 页面能否跳到源码。
- `CHANGELOG.md`。

### 变更

- README 的「安装」一节从“必须本地 link”改为标准 npm 安装流程，保留本地
  link 作为开发路径。
