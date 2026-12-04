import { profile, extensionVersion, assetRevision } from "./profile.js";
import { createConnectionController } from "./connection-controller.js";
import { readAgentBootstrap } from "./bootstrap.js";

const controller = createConnectionController({
  chrome,
  profile,
  extensionVersion,
  assetRevision,
  loadBootstrap: () => readAgentBootstrap({ chrome, profile }),
});

void controller.start().catch(() => {});
