# dsh-niubash-shell

给 DeepSeek Harness 提供一个 **Niubash 驱动的 Bash 工具 `niu`**，并在挂载期间隐藏宿主的 `pwsh` 工具。随包自带固定版本 Niubash 载荷，不需要外部安装。

Windows x64 / arm64 专用。

## 它做了什么

| 行为 | 说明 |
| --- | --- |
| 发布 `niu` 工具 | 模型可见的 Bash 执行入口，参数与宿主 shell 工具同形（`command` / `description` / `script_path` / `workdir` / `timeoutMs` / `graceMs` / `run_in_background` / `sandbox_permissions` / `justification`） |
| 隐藏 `pwsh` | 按 **agent 作用域** `restrict({ deny: ['pwsh'] })`，不污染其它 agent |
| 自带载荷 | `runtime/win32-x64/niubash/` 下是完整 Niubash 1.5.0（107.6 MB），启动时不下载任何东西 |
| 复用宿主沙箱 | 每次调用走 `ctx.sandbox.confine(argv, policy)`，与宿主 `pwsh-sandbox` 使用同一个 confinement provider（见下方「沙箱语义」） |

**它不接管 `ctx.shell`。** 这条设计是有代价权衡的：接管 `ctx.shell` 能复用官方 `tool-bash` 的全部能力（代码量约 1/3），但会和宿主在 Windows 上挂载的 `pwsh-sandbox` 争抢同一个服务，连带影响所有依赖 PowerShell 的插件。发布独立工具则完全不碰宿主执行器，卸载即恢复。

## 沙箱语义（重要，别把它当硬边界）

三档模式**不是**「工作区硬边界」，三者的实际差异如下：

| 模式 | 行为 |
| --- | --- |
| `danger-full-access` | 完全跳过 confinement，不做任何 ACL 处理 |
| `workspace-write` | 先跑 `bin/prepare-workspace.ps1` 给工作区根目录加一条 **目录级** `WRITE_OWNER` ACE（这是 Windows 上设置沙箱完整性标签的前提），再交给 `ctx.sandbox.confine` |
| `read-only` | 同样走 confine，但不准备写权限 |

**Windows 上这个沙箱的 enforcement 是 `partial`，不是 `full`。** 它实现的是「受限令牌 + 目录 DACL」，限制的是**当前账户本来就没有权限的路径**；账户原本就可写的位置不会被拦住。实测（`workspace-write` 模式）：

| 目标 | 结果 |
| --- | --- |
| 工作区内部（含深层子目录） | ✅ 可写 |
| `C:\Windows\System32\` | ❌ `Permission denied` |
| `C:\Program Files\` | ❌ `Permission denied` |
| `C:\Users\<user>\` | ⚠️ **可写**（账户本有权限） |
| `D:\` 根 | ⚠️ **可写**（账户本有权限） |

原因在宿主而非本插件：`@deepseek-ai/dsh-sandbox-windows-acl` 明确声明该 rung 为 partial enforcement，理由包括 NTFS 硬链接可跨路径别名同一文件、读取不设限、以及被其它 AppContainer 工具 ACL 过的树无法收缩。官方 `pwsh-sandbox` 走同一套 provider，行为完全一致。

**因此：不要依赖 `workspace-write` 阻止写入账户本来就有权限的目录。** 它挡的是提权类访问，不是「越界就失败」。需要真正的隔离时，用容器、独立账户或只读挂载。

`workspace-write` 依赖包内两个 PowerShell 脚本（`bin/prepare-workspace.ps1` 与 `bin/workspace-acl.ps1`）。缺任一个，该模式下每一次调用都会在准备阶段失败并报 `DSH workspace preparation failed`——`danger-full-access` 不受影响，这也是这个缺失容易在验证时被漏掉的原因。

## 安装

包内自带载荷，但不能直接 `npm i` 到 profile —— 需要先放到本地再 link：

```powershell
# 1. 放进某处
# 2. 加进 profile 的 package.json 依赖
#    "dsh-niubash-shell": "file:C:/path/to/dsh-niubash-shell"
# 3. 加进 dsh.profile.bundles
#    "dsh-niubash-shell"
# 4. 建 junction 让 node_modules 也能解析
New-Item -ItemType Junction -Path "$env:USERPROFILE\.dsh\profiles\desktop\node_modules\dsh-niubash-shell" `
  -Target "C:\path\to\dsh-niubash-shell"
# 5. 重启 DSH
```

## 配置（`cordis.patch.yml` 的 `dsh-niubash-shell` 行）

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `niuPath` | `""` | 留空则用随包载荷（优先已 provision 的副本）。填绝对路径则强制使用该 `niu.exe`，路径不可用时**报错而不回退**——静默换 shell 会让宿主报的沙箱事实变成假话 |
| `hidePwsh` | `true` | 关闭后 `pwsh` 与 `niu` 并存 |
| `publishNiuTool` | `true` | 关闭后只做 pwsh 隐藏，不发布工具 |
| `extraGuidance` | `""` | 追加到系统提示词的额外指引 |

## 四条不可退让的不变量

这些不是风格偏好，是从原实现里踩出来的：

1. **永远不在没有替代品时隐藏。** `pwsh` 的 mask 只在同作用域的 `niu` 被确认 admitted 之后才安装；`niu` 一旦从注册表消失，mask 立即解除并**拒绝该次装配**。先藏后补 = 会话没有 shell。
2. **作用域限制必须在 `agent.ctx` 上做。** `tools.restrict()` 在全局 ctx 上调用会掩蔽进程里所有 agent。
3. **`restrict()` 返回不等于生效。** 装完要重新读一遍可见面，发现泄漏就报 `RESTRICTION_BLOCKED`，不能假设成功。
4. **判定就绪必须读真实的准入选择。** 把 `context.toolSet` 原样交回 `tools.definitions(agent, toolSet)` / `tools.executable(name, agent, toolSet)`，不要内省它的结构。任何“读不出名字就当作未就绪”的判断都会退化成永不生效的静默失败（见「移植过程中修复的缺陷」第 4 条）。

## 失败姿态：无法验证即拒绝装配

与 dsh-ops 的 `official-tool-hiding.js` 一致：装配阶段只要无法证明「`niu` 已就位、且 `pwsh` 已被挡住」，就**抛出 `RESTRICTION_BLOCKED` 拒绝这次装配**，而不是降级成“什么都不藏 + 打条日志”。

降级姿态的问题在于它是隐形的：会话以为 `pwsh` 已被替换，照常调用它，于是同时跑两个语义不同的 shell。拒绝会把故障暴露在能被修的地方。

有一条必须存在的豁免：**本就不该有 `niu` 的会话不拒绝**。载荷缺失、`publishNiuTool: false`、或沙箱策略不放行 shell 时，`niu` 永远不会注册。对这些 agent 直接放行并撤掉任何残留 mask —— 否则一个本来还能用的会话会因为“藏不住 pwsh”而彻底不可用。这个判定由 `index.js` 的 `shellAuthority()` 提供，通过 `mountPwshSuppression(root, { promised })` 传入。

`mountPwshSuppression` 上的 `promised` 默认是 `() => true`（最严格读法），只有插件装配入口会传入真实判定。

## 已知行为

- **非 Windows 不启用。** 载荷是 Windows 构建；`resolveNiuShell` 会返回 `available: false` 并说明原因，插件正常加载但不发布工具。
- **`read-only` 模式尚未实测。** niu 首启本会生成 `winuxcmd` 命令链接和 `~/.niubash/generated/`；插件在 spawn 前接管 `NIU_ROOT` / `WINUXCMD_PATH` / `NIU_SKIP_WINUXCMD_ACTIVATION` / `PATH` 四个变量，把运行环境指向包内载荷，意图是绕开对用户 home 的写依赖——但这条路径目前只有 `danger-full-access` 与 `workspace-write` 两档经过实测，`read-only` 下 `ls`/`grep` 是否可用未经确认。启用前请自行验证一次。
- **`-c` 模式不读 `~/.niubashrc`。** 这是 niubash 的既定语义，也是 agent 面确定性的来源：`PATH`、alias、函数不会从用户配置里漂进来。
- **不是 MSYS / WSL / Git Bash。** 无 POSIX 模拟层，无路径改写启发式。`D:\repo`、`D:/repo`、`/d/repo`、`/tmp` 都被接受。

## 卸载

从 `dsh.profile.bundles` 移除并删除 junction，重启即可。`pwsh` 工具会随插件卸载自动恢复（mask 由 `ctx.effect` 的 disposer 撤销）。

如果曾用 `niubashCandidates` 的 provisioned 路径，额外清理 `<DSH_HOME>/dsh-ops/shells/niubash`。

## 溯源

`lib/` 的 shell 层与 `runtime/win32-x64/niubash/` 载荷移植自 [dsh-ops](https://github.com/T-Auto/dsh-ops) 0.5.5（MIT）。改动范围：工具名 `ops_bash` → `niu`、常量 `BASH_*` → `NIU_*`、切断对 `policy.js` 与 `capabilities/` 的依赖、重写装配入口与 pwsh 抑制模块、裁剪 `session-shells.js` 至仅保留 `sessionWorkdir`。

`bin/prepare-workspace.ps1` 与 `bin/workspace-acl.ps1` 原样取自同一版本，未修改——`workspace-write` 模式依赖它们，缺失时该模式完全不可用。

移植过程中修复了三处需要记录的缺陷，因为它们都属于「静默失败」而非报错：

1. **`tools/change` 自激循环。** `restrict()` 发出 `tools/change`，本插件监听同一事件并重新 reconcile，于是每轮再 `restrict`。实测 800 ms 内 16 384 次调用，事件循环被 `setImmediate` 队列占满，宿主表现为冻结（无崩溃日志）。修复是比对待处理状态快照后短路返回。
2. **能力真空。** 注册工具与工具对模型可见是两个时机：`restrict` 的 deny 由 `tools/pre-execute` 立即强制，而新注册的工具要等下一次 schema 收集才进入工具表。同一趟里「注册 + 隐藏」会让当前 step 两个工具都不可用。修复是改用 `system-prompt/assemble` 的 `context.toolSet` 判定就绪，它是本 step 的准入事实。
3. **`jobs` 快照过早。** 挂载时 `root.get('jobs')` 返回 `undefined`（核心在插件 fiber 之后才挂载作业注册表），`run_in_background` 参数因此永久缺席。修复是改为 `root.inject(['jobs'], ...)` 并在其出现/消失时重新发布定义。
4. **`toolSet` 的形状读错（v0.1.0 线上实际缺陷）。** `tools.resolve()` 返回的是 `Object.freeze({ dispose(), view(scope) })`，不是 `Set`：没有 `.has`，也不可迭代。旧代码的 `namesOf()` 只认 `Set`/可迭代，于是对每个真实 step 都返回 `undefined`，`reconcileScope` 每次提前 `return`，`restrict({ deny: ['pwsh'] })` **一次都没执行过**——`hidePwsh: true` 从来没有生效，`pwsh` 一直可见。

   它之所以在自测里“通过”，是因为自测的假宿主手工塞了 `toolSet: new Set([...])`，验证的是自己编的契约而非宿主契约。这类错误的共同点是**静默失败**：不抛错，只是什么都不做。

   现在不再内省选择集的形状：把 `toolSet` 原样交回 `tools.definitions(agent, toolSet)` / `tools.executable(name, agent, toolSet)`，让宿主自己解释它（dsh-ops 的做法）。同时把状态机改成**边沿触发**：mask 已装且健康就不再重算，否则下一步会发现注册表里已经没有 `pwsh`，从而误判“无需隐藏”、卸载 mask、下一步再装——能力面永久抖动。替换物消失时（`niu` 不在注册表）才解除 mask，保证不会留下没有 shell 的会话。

   `system-prompt/assemble` 无法改变它正在组装的那一步的工具表（声明在 waterfall 之前就已收集），所以首个 step 仍会把 `pwsh` 递给模型。补一条 `tools/pre-execute` 闸门：只有拿到肯定证据才拒绝——该 step 的捕获选择集里准入 `niu`，或该作用域已装着生效中的 mask；其余放行，避免在没有替代品时锁死 shell。

5. **延迟写入被自己撤销。** 宿主的 append 重入拒绝会让 `restrict()` 延后落盘（25/100/400/1000 ms 退避）。延后期间注册表里 `pwsh` 当然还在，于是“装完立刻回读校验”会把**尚未落盘的正常写入**判成泄漏，`clear()` 撤销它——而撤销的正是那笔欠着的写入，mask 于是在繁忙宿主上永远装不上。修复是照 dsh-ops 加 `publicationPending(dispose)` 守卫：`apply()` 单条验证前跳过、`reconcileAll` 整体跳过。

6. **`attach()` 对已知作用域返回 `undefined`。** 本意是“已存在就别重复登记”，实际效果是装配闸门从第二步起每一轮都拿到 `undefined`、直接 `return next()`——闸门静默变成了空操作。前几轮之所以看起来正常，是因为第一步已经把 mask 装上了；一旦 mask 需要重新验证（替换物消失、宿主抖动），就再也没有代码去检查它。修复是 `attach()` 对已知作用域返回**已有 entry**。

   这条同样是静默失败：没有异常，没有日志，只有一个永远走不到的 `if`。

回归测试在仓库根目录，用安装版 DSH 运行时（真实 `ToolsService` + `SystemPrompt` + native executor + `tools.resolve()`），不构造任何宿主对象：

| 文件 | 覆盖 |
| --- | --- |
| `repro-suppress.mjs` | 主链路：惰性安装、下一步生效、跨步稳定；替换物消失时**拒绝装配**；未承诺 `niu` 的 agent 正常放行 |
| `repro-edge.mjs` | 两个 agent 的作用域隔离；闸门在“有 `niu`”时拒绝 `pwsh`、无 `niu` 时放行 |
| `probe-shape.mjs` | 选择集形状不可解释时“不下判断”（不误装 mask，也不误拒 `pwsh`） |
| `probe-deferred.mjs` | 宿主拒绝一次写入：该步被拒绝（严格姿态），重试落盘后下一步正常 |

关键路径都做过**变异测试**：把 `throw new Error(entry.error)` 改成 `void entry.error`，`repro-suppress` 立刻失败；把 `promised` 豁免改成 `if (false)`，未承诺 `niu` 的 agent 用例立刻失败。说明这两条都不是装饰。

`sh verify-suppress.sh` 一次性跑全部，退出码即结果。


