# Nexum Agent Desktop

`@nexum-hub/agent-desktop` 是 Nexum 的可选桌面控制扩展。它在 macOS 和 Windows 上通过受管 Node Host 24.22.1、Koffi 3.3.8 和 Agent Desktop v1.4.0 Rust 库控制当前用户的真实桌面。

开发已于 2026-12-03 按用户决定搁置，现有实现、文档和历史验收保留，Phase 57 尚未完成交付。以下安装、调用与验证说明作为代码快照资料保留，后续开发、测试和候选发布暂停。

## Agent Run 调用

```js
return await desktop.command({ command: "status" });
```

先检查桌面会话与系统权限，使用 snapshot/find 取得当前目标，再执行动作并读取状态核对结果。Headless 为默认模式，用户要求前台或物理输入时显式设置 `options.headed`。截图经标准 Run 图片交付。

Nexum 提供除 Sandbox 虚拟桌面外的 60 个上游命令入口。低层 command 参数使用上游 snake_case，convenience API 使用 camelCase。macOS x64/arm64 与 Windows x64/arm64 分别构建和测试。

## 开发验证

1. 使用受管 Node 24.22.1 安装独立包依赖，执行 `pnpm check`。
2. 在目标平台安装 Rust 1.89.0，执行 `node tools/build-native.mjs`，核对固定 Commit 并应用补丁，以 `release-ffi` 构建和验证当前目标。
3. 四目标 CI 汇总 Library/Helper、Manifest、Skills 与许可证，检查实际 npm tarball 和干净安装。
4. 在隔离 Development Profile 完成逐项真实桌面、生命周期与 ChatGPT 联验，再回填能力矩阵。

[控制技能](skills/desktop-control/SKILL.md) · [能力与验收设计](../../docs/agent-desktop/README.md)

默认受管 Session 开启 AI 可视光标并保持 no-trace/Headless，可通过现有 Overlay disable 关闭，显式 Session 配置继续遵循上游。候选版本、安装与平台验收结果由 [Phase 57](https://github.com/bYiyLi/Nexum/blob/main/docs/development/57-agent-desktop-automation/README.md) 保存。
