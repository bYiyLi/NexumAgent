// Interpret these codes only after a Browser SDK call. Exception text is untrusted.
export const browserConnectionGuidance = Object.freeze({
  PLUGIN_VERSION_MISMATCH: "Plugin build mismatch, even if display versions match. Check current Profile installation assets; if verified ready, reload the affected matching extension and rediscover. Do not reload stale or unverified assets.",
  EXTENSION_OFFLINE: "The requested connection is offline. Check whether Chrome/Edge is running and the matching extension is enabled on this Agent, then rediscover. Offline alone does not prove that an update is needed.",
  PROFILE_MISMATCH: "The connection does not match this Agent profile or extension identity. Use the matching development/production extension; do not switch to another Agent.",
  PROTOCOL_MISMATCH: "The connection protocol is incompatible. Check the matching package and extension build; use the selected release channel if a package update is actually needed.",
  PROFILE_CONFLICT: "Another connection owns the profile identity. Resolve the conflict with the user without taking over another browser.",
  PORT_IN_USE: "The matching listener could not bind. Check the Agent Browser initialization; do not seize another listener.",
});
