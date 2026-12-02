# 桌面控制

需要访问当前 Nexum Agent 的 macOS 或 Windows 原生应用、窗口和系统界面时使用 `desktop.command`。先执行 status 检查桌面会话，按 [Desktop Control](../skills/desktop-control/SKILL.md) 观察目标、执行动作并使用新状态验证结果。命令参数查阅发现阶段提供的 Schema。

默认使用 Headless。用户要求前台或物理输入时设置 `options.headed`，并检查平台返回的权限与策略。依赖界面变化的下一动作使用新 snapshot、get 或 screenshot 选择目标。结果未知时先读取目标状态，再决定下一步。permissions 默认只读，用户明确要求授权时才调用 request/guide。


用户要求保留自己的鼠标和前台操作时保持 Headless。默认受管 Session 开启 AI 光标并保持 no-trace，按 label、ripple 和 highlight 观察 AI 工作，可通过现有 Overlay disable 关闭显示。显式 Session 配置继续按上游参数。Overlay 的展示不改变动作的输入策略。Headless 缺少语义能力时保留系统限制，不自动改成 Headed。


高级 Native pointer 的 drag、mouseEvent、mouseEventWithModifiers、mouseWheel 使用原生物理输入，需在 args 内提供 `headed: true`。普通 command 的前台选项仍是 `options.headed`。用户要求保留自己鼠标操作时继续使用 Headless 语义路径。
