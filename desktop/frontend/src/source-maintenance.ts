export type SourceMaintenanceInput = {
  resourceId:string; revision:string; kind:"mcp"|"openapi"; action:"inspect"|"prepare"|"apply"|"cancel";
  mode?:"configure"|"refresh"|"upgrade"; patch?:string; version?:string; ticket?:string;
};
export type SourceMaintenanceResult = {
  status:"available"|"prepared"|"succeeded"|"cancelled"|"current"|"busy"|"changed"|"failed"|"unknown"|"unavailable"|"auth_required";
  review?:string; ticket?:string; revision?:string;
};
export type MaintainSource = (input:SourceMaintenanceInput)=>Promise<SourceMaintenanceResult>;
