---
name: desktop-control
description: 通过 Nexum Agent 的 macOS 或 Windows 原生桌面扩展观察应用窗口、定位控件、执行用户要求的桌面操作、等待并验证结果。
---

# 原生桌面控制

先执行 status 确认当前 Agent 的桌面会话和系统权限。snapshot/find 提供应用或窗口范围，依据当前结果选择目标。对当前 Session 的引用执行 action，再通过有界 wait、get、is、新 snapshot 或 screenshot 验证用户要求的实际状态。依赖前一步界面变化的下一动作，依据这次新观察重新选择目标。完整参数与平台选项读取发现阶段提供的 command Schema。

- 写入前确认应用、窗口和控件身份。引用过期或命中多个对象时重新观察并缩小范围。
- 使用截图坐标前确认当前截图范围、显示器、缩放比例与坐标空间。窗口移动、分辨率或 DPI 改变后重新截图定位。
- Headless 为默认模式。用户要求前台或物理输入时设置 `options.headed`，遵循系统实际允许的输入方式。
- Native pointer 的 drag/mouseEvent/mouseEventWithModifiers/mouseWheel 需要物理输入意图 `args.headed: true`，普通 command 使用 `options.headed`。
- 用户要求不争用自己的鼠标时保持 Headless，默认受管 Session 显示 AI 目标、label、ripple 与 highlight，并保持 no-trace，可通过现有 Overlay disable 关闭。显式 Session 的 cursor 参数继续按上游。Overlay 只改变展示，Headless 能力不足时保留策略错误。
- 保留上游 envelope，检查 `envelope.ok` 和 `error.disposition`。动作已派发且结果未知时先观察，禁止自动重放点击、提交或输入。
- 优先用 press、mouse-click、drag 完成闭合输入。按住输入仅在当前版本已验收的受管 Session 中使用，并在同一 Run 配对释放。若原生返回安全拒绝，使用闭合动作或报告限制。
- macOS 的 Accessibility、Screen Recording、Automation 和 Windows 交互桌面/UIA 权限由系统管理。权限不足时报告拒绝与适用恢复建议，用户明确要求授权才调用 permissions request/guide。
- 截图通过 Run 的图片输出交付。Trace 使用明确启用 Trace 的 Session，导出文件后核对标准 Output 结果。
- 用户接管时通过现有 Run 取消或 requestInput 暂停依赖操作，等待用户返回后重新观察桌面与目标。
- skills 读取随包固定的上游资料。实际能力依据当前扩展返回结果和目标系统，Snapshot/Find/Action 的成功必须用目标状态读回验证。
