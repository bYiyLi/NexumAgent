# Agent Desktop npm 包与 Native 发行设计

## 1. 包与源码身份

| 项目 | 值 |
|---|---|
| npm / namespace | `@nexum-hub/agent-desktop` / `desktop` |
| API Version / 初始 dist-tag | 1 / next |
| Node / Koffi | 24.22.1 / 3.3.8 |
| 上游 | v1.4.0 / `43d839c169979447d3f2773193fc99e41ee7fcde` |
| 目标 | darwin-arm64、darwin-x64、win32-arm64、win32-x64 |

Koffi 是扩展自身直接依赖。公共 SDK peer 使用当前已发布且兼容的版本范围，SDK、Browser 与 Agent Desktop 保持独立版本。

固定源码锁记录仓库、Tag、Commit、Rust Toolchain、ABI 与 Patch Version。构建核对实际 Commit 后应用可审查补丁，使用 `release-ffi` 构建真实平台 Adapter 与 Helper。生成 Header/binding、Rust Args/Schema 与实际符号三方一致性检查。

## 2. 包内容

```text
packages/agent-desktop/
  src/client/       TypeScript SDK 与类型
  src/extension/    MethodDefinition、Session、资源与结果
  src/native/       Koffi、Worker、Manifest loader 与安全 wrapper
  upstream/         source.lock.json 与 Patch
  tools/            构建、生成、制品校验
  native/           manifest.json 与四目标 Library/Helper
  instructions/
  scripts/
  skills/desktop-control/
  upstream-skills/
  THIRD_PARTY_NOTICES.md
  THIRD_PARTY_NOTICES.generated.txt
```

源码目录中的 Native binding 参与 Git 跟踪，生成二进制目录保持构建产物属性。单一 npm 包包含四目标 Library/Helper，安装使用包内资产。包内 Skills 覆盖本包真实设备控制范围。

Manifest 记录 upstream Commit、Patch Version、ABI Major、Node/Koffi、target triple、Library/Helper 相对路径、大小和 SHA-256。加载前校验真实包内路径与 Hash，加载后验证 ABI 和所有使用到的布局。

## 3. CI 与组包

macOS Apple Silicon、macOS Intel、Windows x64、Windows ARM64 任务分别构建和原生装载，各自输出制品与许可证清单。macOS arm64 任务提供固定上游的随包 Skills。四组制品汇总后验证完整目标集合和文件内容。

对实际 npm tarball 检查 files allowlist、四目标文件与 Hash、License/Notice、Instructions、Skills、SDK types 和包体积。干净安装无需 Rust Toolchain，可以直接加载当前平台。归档排除 Cargo target、测试 fixture、日志、用户 Profile、Session、Trace、截图和个人路径。

## 4. next 发布与 Dev 联验

Agent Desktop 的发布选择只发布本包 next 候选。`npm-release.mjs` 和 `npm-next.yml` 继续使用现有 OIDC 合同，明确包版本、源码提交和所验收制品。发布回读 Registry 的 version、next dist-tag、Integrity 和实际 tarball。

候选包随后通过 Dev Agent 的通用 npm Maintenance 流程验证安装、启用、停用、更新和移除。Package 发布、安装、Extension enable、OS 授权和真实控制分别留下事实记录。公开稳定版、Cloud 部署与生产 Agent 生命周期由相应用户授权控制。

## 5. 许可证与供应链

保留上游 Apache-2.0 LICENSE/NOTICE、Koffi MIT 与运行依赖的第三方声明。生成清单按真实目标的依赖闭包汇总，记录来源和 License 文本 Hash。

Library/Helper 做文件格式、架构、依赖、大小和 SHA-256 校验。生产制品不包含 panic-injection 测试符号。平台签名以实际证据声明，发行记录保留准确源提交、Patch 与制品身份。


## 6. 当前构建与发布结果

提交 `d89657aa155387701e5614f6181bfa9e06ca1f3f` 的四目标 CI Run 46844904892 已全部成功。Windows x64/arm64 的包检查各 23/23 passed，Mac x64/arm64 各 22 passed、1 项 Windows ACL 条件跳过，各目标真实 Native runner 均 5/5 passed，Native API 纯逻辑测试为 8 项。[四目标 CI](https://github.com/bYiyLi/NexumAgent/actions/runs/46844904892)

四目标 CI 资产已下载、merge/verify 成功，本地 `@nexum-hub/agent-desktop@0.0.1` 真实候选 tarball 校验通过，共 60 个文件，状态为 prepared。npm next 发布/Registry 回读、Dev 安装更新移除及 ChatGPT 联验尚待完成。Windows 真机验收继续 deferred。


候选包校验日志为 `nexum-phase57-four-target-pack-verify.log`，SHA-256 为 `f956aba2b0ae7bcec79b86b8f53e9fb18e32eb468661d7ec2a5466f47403d65b`。该本地候选尚未发布。默认 cursor 的后续源码变更尚待新提交，四目标 CI 的已通过身份仍是 d89657aa，不能据此声明新默认源码已经过四目标 CI。
