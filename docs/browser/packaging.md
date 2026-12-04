# Nexum browser 包、插件与独立发行

## 身份与安装

产品显示名固定 **Nexum browser**；npm 技术包名设计为 `@nexum-hub/browser`，namespace 为 `browser`。技术包名的 registry 可用性、所有权、发布权限和许可证在正式发行前核实；2026-11-16 只读查询公共 registry 的该名称未找到可公开获取的版本；这不是名称保留或未来可发布保证，本设计不声称名称已取得。本包独立 semver，不以 Agent 版本代替插件/协议版本。

官方内置包是 Agent 仓库内维护的可选第一方包：Agent 默认依赖/安装命令/初始化/首次上线不包含它，未安装或未启用时没有其端口、SDK、文档注入或浏览器扫描。用户经 maintenance.packages.install 安装指定版本，再经 maintenance.extensions.enable 启用。卸载走先检查占用/停用，再 remove；仅 npm 安装成功不表示浏览器插件已经装好或已连接。

本包 `package.json` 的主要公开字段（实际文件为发行依据）：

```json
{
  "name": "@nexum-hub/browser",
  "type": "module",
  "license": "UNLICENSED",
  "files": [
    "dist",
    "browser-extension",
    "instructions",
    "scripts",
    "skills",
    "README.md",
    "implementation.json"
  ],
  "exports": {
    ".": {
      "types": "./dist/client/index.d.ts",
      "import": "./dist/client/index.js"
    },
    "./nexum": {
      "types": "./dist/extension/index.d.ts",
      "import": "./dist/extension/index.js"
    }
  },
  "nexum": {
    "apiVersion": 1,
    "namespace": "browser",
    "permissions": ["connection", "path", "resource", "url"],
    "instructions": "./instructions/README.md",
    "scripts": "./scripts",
    "skills": "./skills"
  }
}
```

permissions 表达需要连接、路径和资源能力；具体平台注册键及方法子集须以公共协议包正式导出固化，不以自创字符串授予权限。无 postinstall 自动启用/监听/浏览器安装/系统服务注册。内部使用公开 @nexum-hub/sdk 类型；运行依赖仅为本包真实需要的 Node 库，不拉入 Avru/QuickJS/FRPC/Host 私有运行时。

## 四类贡献

- SDK：完整方法表及类型；普通入口只构造公开客户端，扩展入口负责受管实现。
- instructions：使用时机、先观察后操作再验证、目标/引用、默认全自动与用户停止、未知副作用不重放、结果实际交付、浏览器原生限制。
- scripts：真实 .js 元数据/Schema 的可复用流程，如浏览器发现、页面观察、截图与文件交付、页面操作验证；不自动执行。
- Skills：按任务选择浏览器控制、页面验收、资料提取和下载/附件流程；先元数据，再正文及相对资源。

四类内容的 owner/namespace/版本/修订统一；启停换版整体准备/发布，不混合新 Skill 与旧方法。资料源留包内，Skill 阅读副本沿通用机制，不覆盖 Agent 根 README、其他扩展或全局资料目录。用户指令及模型权限不由网页内容覆盖。

## 浏览器插件交付

每个 npm 制品携带匹配版本的 production/development 插件构建和 release-info（包/插件/协议版本、稳定 ID、文件 hash/平台范围）。包维护把插件文件准备到 profile 稳定目录；浏览器原生确认由用户完成，更新后需重新加载时明确反馈，不能静默操作浏览器扩展管理页。

构建时按文件名确定排序，对实际资产字节（含 manifest、profile/version 源码，不含摘要字段本身）逐文件 SHA-256 后生成整体 assetRevision。摘要固化进生成的 profile.js，由 Worker 静态导入；安装生命周期核对同一批暂存字节与该常量后原子发布，并在安装描述中记录摘要。安装脚本核对实际资产与安装描述，但不推断运行状态。Agent 以已验证的包内构建摘要为预期值，按 [连接协议](connection.md) 校验运行中插件，避免 npm 测试版本共用 manifest 版本号时误接纳旧 Worker。构建内容不变时摘要稳定；不增加独立的发布编号管理、配置或 SDK 方法。

生产与开发插件各有稳定公钥/ID、显示名称与独立 storage，固定对应端口和 profile。不得从 npx 缓存、临时构建目录或另一 profile 加载。退出/停用/卸载包会中止连接，浏览器插件显示离线并退避；不删除用户浏览器配置、书签、历史或全部下载。

## 独立 npm 发布资格

1. 检查技术名称/权限、许可证及依赖告知，固定源 revision、锁文件、制品 SHA-256/512；未取得发布权限不声称已发布。
2. 三平台 package build/check、干净环境安装/启用/停用、两 profile 共存、Chrome/Edge 真插件、完整 SDK/文件/Host 验收通过，逐项记录限制。
3. 先用 npm pack --json 生成候选，检查**实际 tarball 的文件、链接目标、字节与 hash**（dry-run 仅作预检）：仅本包运行文件、自己编写的手册/脚本/Skills、配套插件和必要许可；没有源码秘密、数据、缓存、测试临时文件或原始参考。
4. 必须排除 `docs/browser/archive/**`、Avru 原始文档、`26.1103.32239/**`、原始 API/能力文档、OpenAI 运行脚本/二进制、node_modules、Cloud 私有设计及本机状态。发布手册从本包现行 SDK/类型/使用正文生成，不能原样复制含 archive 链接的开发设计目录；tarball 内手册的本地链接也必须全部可用。资料归档不授予对外再分发许可；公开 Git 提交/推送前也需单独核实参考资料可分发边界。
5. 使用本包自己的版本与 next/latest 标签；SDK 与 Browser 通过 Agent 仓库的独立 npm 发布流程同版发行，Cloud/Native 发行不自动发布本包，本包发行不更新 Agent 二进制。两个 npm 通道都执行版本注入、完整组件检查与实际 tarball 验证。公开插件仅包含未配置的 bootstrap 模板。发布动作需要实际发行任务授权，不由本次设计写入推定。

2026-12-05 用户批准 Phase 55 已实现和验收范围直接进入正式 npm 发行。Windows 真机、真实锁屏及 CBM 保持 deferred，不宣称通过；当前发行不关闭整个 Phase，也不扩大平台或场景支持承诺。第 2 项的完整原生验收缺口继续按 Phase 55 台账跟踪，不能以正式版本或组件测试替代。
6. 发布后只读回查 registry 名称/版本/完整性、下载同一 tarball，验证导入入口和固定插件 hash。结果未知先查状态，不盲目重发版本。npm 可获取、用户已安装、插件已加载、已连接和完整产品验收分别记录。

仓库归档、设计完成、npm 候选、真实发布和用户机器接入各有独立证据。发布前清单检查是本包验收的一部分，不能靠忽略目录名称假定没有打包原始资料。

### 能力缺失与版本恢复

Browser 软件包（npm package version）、SDK 扩展实际发布状态、磁盘插件资产（extensionVersion/assetRevision）及运行中的浏览器握手分开观察。所需能力未发布时从平台 environment-maintenance 诊断 @nexum-hub/browser；正式/测试通道分别使用 latest/next，实际版本与标签以当前 Profile 配置的 Registry 查询为准。不因离线或清单告警直接认定版本过旧或插件未安装。更新批准并完成必要重启后，以当前 Browser 包生成的稳定安装目录及 Expected asset revision 指导安装、启用或重载；相同显示版本不代表相同构建。PLUGIN_VERSION_MISMATCH 表示已确认握手版本/构建不匹配，须先确认当前资产校验通过，再指导用户重载受影响 Profile 的匹配插件并重新发现；其他健康连接保留。匹配插件已连接且未要求重载时不因历史 npm 更新而重载。插件安装或启用状态未知时先核对；安装资产校验失败时不提供猜测路径或引导加载旧资产。插件工具栏在整轮连接失败后按固定错误分类给出对应恢复建议，不展示端点提供的任意文字；重连成功清除旧提示。
