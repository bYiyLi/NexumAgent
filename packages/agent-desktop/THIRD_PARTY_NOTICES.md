# 第三方许可

- 发行包中的原生库、平台 Helper 和上游技能来自 vercel-labs/agent-desktop v1.4.0，固定提交为 43d839c169979447d3f2773193fc99e41ee7fcde，许可见 [LICENSE-AGENT-DESKTOP](LICENSE-AGENT-DESKTOP)。
- Nexum 对该固定版应用的补丁记录在源码仓的 upstream/patches 目录。
- 原生绑定使用 Koffi 3.3.8，按 MIT 许可分发。
- macOS x64/arm64 与 Windows x64/arm64 四目标发行包的 THIRD_PARTY_NOTICES.generated.txt 记录从固定 Cargo 依赖图和实际安装依赖收集的许可及随包授权文本。
- 随包 Skills 由上述固定版本派生。Nexum 删除了核心与 macOS 资料中的 Sandbox/VM 设置及恢复说明、Windows 资料中的自建容器建议，并移除了 FFI 错误表的 Sandbox 命令建议。修改文件包含 Nexum 修改注记，原上游许可、来源与 ABI 错误定义保留。
