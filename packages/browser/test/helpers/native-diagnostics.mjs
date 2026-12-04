// Copied into the owned MV3 Worker through Inspector for startup diagnostics.
// Keep this function self-contained: no imports, closures or stored text may
// enter its output. Counts are deliberately capped; this is not a cleanup receipt.
export function nativeStorageDiagnosticFacts(local, session) {
  const maximumCount = 1024;
  const data = (value, key) => {
    if (value === null || typeof value !== "object") return undefined;
    try {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      return descriptor && Object.hasOwn(descriptor, "value") ? descriptor.value : undefined;
    } catch { return undefined; }
  };
  const present = value => typeof value === "string" && value.length > 0;
  const mode = value => value === "local" || value === "remote" ? value : "unknown";
  const count = value => {
    try {
      if (!Array.isArray(value)) return 0;
      const length = data(value, "length");
      return Number.isSafeInteger(length) && length >= 0 ? Math.min(length, maximumCount) : 0;
    } catch { return 0; }
  };
  const settings = data(local, "nexumConnectionSettings"), scope = data(session, "nexumConnectionScope");
  const controls = data(session, "nexumOwnedControls"), owned = { count: count(controls), keys: 0, buttons: 0, streams: 0 };
  for (let index = 0; index < owned.count; index++) {
    const control = data(controls, String(index));
    for (const kind of ["keys", "buttons", "streams"])
      owned[kind] = Math.min(maximumCount, owned[kind] + count(data(control, kind)));
  }
  return {
    hasBrowserProfileId: present(data(local, "nexumBrowserProfileId")),
    hasBrowserSessionId: present(data(session, "nexumBrowserSessionId")),
    connection: { mode: mode(data(settings, "mode")),
      hasRemoteUrl: present(data(settings, "remoteUrl")), hasToken: present(data(settings, "token")) },
    scope: { mode: mode(data(scope, "mode")), hasAgentId: present(data(scope, "agentId")) },
    owned,
    closedLeaseCount: count(data(session, "nexumClosedLeases")),
    visualMarkerCount: count(data(session, "nexumVisualMarkers")),
  };
}
