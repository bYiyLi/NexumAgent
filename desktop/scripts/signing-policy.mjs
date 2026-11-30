const policies = new Set(["candidate", "unsigned", "required"]);

export function resolveDistributionSigningPolicy({
  profile,
  releaseBuild,
  requested = "candidate",
}) {
  if (profile !== "development" && profile !== "production")
    throw new Error("Unknown Desktop profile");
  if (!policies.has(requested)) throw new Error("Unknown signing policy");
  if (
    requested === "required" &&
    (profile !== "production" || !releaseBuild)
  ) {
    throw new Error(
      "Distribution signing requires a trusted production release build",
    );
  }
  if (
    releaseBuild &&
    profile === "production" &&
    requested === "candidate"
  ) {
    throw new Error(
      "Production release must explicitly choose unsigned or required distribution signing",
    );
  }
  return requested;
}
