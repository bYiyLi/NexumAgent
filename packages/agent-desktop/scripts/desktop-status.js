/**
{
  "scriptName": "desktop-status.js",
  "scriptDesc": "读取当前 Agent 的桌面状态和系统权限",
  "scriptWhenUse": "准备操作原生桌面应用或诊断桌面会话时",
  "scriptInputSchema": { "type": "object", "additionalProperties": false },
  "scriptOpenDefault": true
}
*/
return desktop.command({ command: "status" });
