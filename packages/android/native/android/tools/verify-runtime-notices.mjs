#!/usr/bin/env node
// Run against fresh Gradle evidence; never discover dependencies from cache contents.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFile, readdir, stat, writeFile } from "node:fs/promises";
import { basename, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const configuration = ":companion:debugRuntimeClasspath";
const application = {
  id: "com.nexum.mobile.companion",
  name: "Nexum Link",
  version: "0.1.0",
  configuration,
};
const noticesDir = fileURLToPath(
  new URL("../companion/src/main/assets/third-party-notices/", import.meta.url),
);
const inventoryFilename = "runtime-dependencies.json";
const sbomFilename = "runtime-dependencies.cyclonedx.json";
const expectedComponents = [
  {
    coordinate: "org.jetbrains.kotlin:kotlin-stdlib:2.3.10",
    variant: "jvmRuntimeElements",
    artifact: {
      filename: "kotlin-stdlib-2.3.10.jar",
      sha256:
        "f61662c6d3a2f8ef5bd34362a02d877772c39f393cd394feb259dfaf7f4d8437",
      size: 1797000,
    },
    licenseExpression: "Apache-2.0 AND BSD-3-Clause AND BSL-1.0",
    provenanceHashes: {
      pom: "4a3f8ed8a44c7ed8b31ae5101334880587c10970653f4b3b944fdb23830b2420",
      sources:
        "21a3acec677a5483cacd6e956bee49f1f816c0e9ece3b39d188b6fd3720fd306",
    },
    projectUrl: "https://github.com/JetBrains/kotlin/tree/v2.3.10",
  },
  {
    coordinate: "org.jetbrains:annotations:13.0",
    variant: "runtime",
    artifact: {
      filename: "annotations-13.0.jar",
      sha256:
        "ace2a10dc8e2d5fd34925ecac03e4988b2c0f851650c94b8cef49ba1bd111478",
      size: 17536,
    },
    licenseExpression: "Apache-2.0",
    provenanceHashes: {
      pom: "965aeb2bedff369819bdde1bf7a0b3b89b8247dd69c88b86375d76163bb8c397",
      sources:
        "42a5e144b8e81d50d6913d1007b695e62e614705268d8cf9f13dbdc478c2c68e",
    },
    projectUrl: "https://github.com/JetBrains/java-annotations",
  },
];
// Audited source assets are pinned here, independently of the packaged inventory.
const licenseHashes = {
  "NOTICE.txt":
    "966c3cdb1c1c0a3501b7c20074b5372a76e0c1c68aa601ab6af9c22d29faf9ec",
  "COPYRIGHT.txt":
    "6b81f9b81fb0a151233be91be45b7dcf06cec7845b0450d936966596b94a8c18",
  "LICENSE-Apache-2.0.txt":
    "cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30",
  "LICENSE-BSD-3-Clause-ThreeTenBP.txt":
    "d1bc53b493a3ab387b42717ed5c4b1976a5048996f81154278100bff86d39331",
  "LICENSE-BSL-1.0.txt":
    "8d8291caf1cee26d23acf3eb67c9f9a2d58f1c681b16a4fbe8cbfb9e3c0b5a9b",
};
const attributionIndex = {
  url: "https://raw.githubusercontent.com/JetBrains/kotlin/v2.3.10/license/README.md",
  sha256: "8bed2981334c602c512a09f50ca7806e1450ee1ca56065f4a2d2f47b5003fc7f",
  size: 17942,
};
const embeddedLicenseFiles = {
  "Apache-2.0": "LICENSE-Apache-2.0.txt",
  "BSD-3-Clause": "LICENSE-BSD-3-Clause-ThreeTenBP.txt",
  "BSL-1.0": "LICENSE-BSL-1.0.txt",
};
const kotlinEmbeddedSources = [
  {
    name: "GWT-derived collections",
    sourcePath: "commonMain/kotlin/collections",
    licenseExpression: "Apache-2.0",
  },
  {
    name: "Guava UnsignedLongs-derived unsigned arithmetic",
    sourcePath: "jvmMain/kotlin/util/UnsignedJVM.kt",
    licenseExpression: "Apache-2.0",
  },
  {
    name: "ThreeTenBP-derived time implementation",
    sourcePath: "commonMain/kotlin/time",
    licenseExpression: "BSD-3-Clause",
  },
  {
    name: "Boost-derived special math functions",
    sourcePath: "jvmMain/kotlin/util/MathJVM.kt",
    licenseExpression: "BSL-1.0",
  },
];
const expectedEdges = [
  { ref: application.id, dependsOn: [expectedComponents[0].coordinate] },
  {
    ref: expectedComponents[0].coordinate,
    dependsOn: [expectedComponents[1].coordinate],
  },
  { ref: expectedComponents[1].coordinate, dependsOn: [] },
];

function requireCondition(value, message) {
  if (!value) throw new Error(message);
}

function exact(actual, expected, label) {
  requireCondition(
    JSON.stringify(actual) === JSON.stringify(expected),
    `${label} does not match the audited runtime`,
  );
}

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function validHash(value, label) {
  requireCondition(
    typeof value === "string" && /^[a-f0-9]{64}$/.test(value),
    `${label} must be a SHA-256 digest`,
  );
}

function httpsUrl(value, label) {
  const url = new URL(value);
  requireCondition(
    url.protocol === "https:" &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash,
    `${label} must be a public HTTPS source URL`,
  );
}

function mavenUrl(value, coordinate, suffix, label) {
  const [group, name, version] = coordinate.split(":");
  const path = `${group.replaceAll(".", "/")}/${name}/${version}/${name}-${version}${suffix}`;
  requireCondition(
    [
      `https://repo.maven.apache.org/maven2/${path}`,
      `https://repo1.maven.org/maven2/${path}`,
    ].includes(value),
    `${label} must identify the fixed Maven Central artifact`,
  );
}

function parseArgs(args) {
  const result = {};
  for (let index = 0; index < args.length; index += 1) {
    const flag = args[index];
    requireCondition(
      ["--resolved", "--dependencies", "--write-sbom", "--apk"].includes(flag),
      `Unknown argument: ${flag}`,
    );
    requireCondition(result[flag] === undefined, `Repeated argument: ${flag}`);
    if (flag === "--write-sbom") result[flag] = true;
    else {
      const value = args[++index];
      requireCondition(
        value && !value.startsWith("--"),
        `Missing value for ${flag}`,
      );
      result[flag] = value;
    }
  }
  requireCondition(
    result["--resolved"] && result["--dependencies"],
    "Usage: node tools/verify-runtime-notices.mjs --resolved <Gradle JSON> --dependencies <Gradle dependencies text> [--write-sbom] [--apk <APK>]",
  );
  return result;
}

async function verifyResolved(resolved) {
  exact(resolved.configuration, configuration, "Resolved configuration");
  requireCondition(
    Array.isArray(resolved.components) && resolved.components.length === 3,
    "Expected the root project and exactly two resolved runtime components",
  );
  const selected = [
    { coordinate: "project :companion", variant: "debugRuntimeClasspath" },
    ...expectedComponents,
  ];
  exact(
    resolved.components.map((component) => component.id).sort(),
    selected.map((component) => component.coordinate).sort(),
    "Resolved components",
  );
  for (const expected of selected) {
    const component = resolved.components.find(
      (item) => item.id === expected.coordinate,
    );
    exact(
      component.variants?.map((variant) => variant.name),
      [expected.variant],
      `Resolved variant for ${expected.coordinate}`,
    );
    exact(
      component.variants[0].attributes?.["org.gradle.usage"],
      "java-runtime",
      `Runtime usage for ${expected.coordinate}`,
    );
  }
  requireCondition(
    Array.isArray(resolved.artifacts) && resolved.artifacts.length === 2,
    "Expected exactly two runtime JAR artifacts",
  );
  exact(
    resolved.artifacts.map((artifact) => artifact.coordinate).sort(),
    expectedComponents.map((component) => component.coordinate).sort(),
    "Resolved artifacts",
  );
  for (const expected of expectedComponents) {
    const artifact = resolved.artifacts.find(
      (item) => item.coordinate === expected.coordinate,
    );
    exact(artifact.type, "jar", `Artifact type for ${expected.coordinate}`);
    exact(
      artifact.classifier,
      null,
      `Artifact classifier for ${expected.coordinate}`,
    );
    exact(
      artifact.name,
      expected.coordinate.split(":")[1],
      `Artifact name for ${expected.coordinate}`,
    );
    requireCondition(
      typeof artifact.file === "string" && isAbsolute(artifact.file),
      `Missing actual Gradle artifact file for ${expected.coordinate}`,
    );
    exact(
      basename(artifact.file),
      expected.artifact.filename,
      `Artifact filename for ${expected.coordinate}`,
    );
    requireCondition(
      (await stat(artifact.file)).isFile(),
      `Gradle artifact must be a regular file for ${expected.coordinate}`,
    );
    const bytes = await readFile(artifact.file);
    exact(
      bytes.length,
      expected.artifact.size,
      `Artifact size for ${expected.coordinate}`,
    );
    exact(
      sha256(bytes),
      expected.artifact.sha256,
      `Artifact digest for ${expected.coordinate}`,
    );
  }
}

function verifyDependencyTree(text) {
  const lines = text.replaceAll("\r\n", "\n").split("\n");
  requireCondition(
    lines.filter((line) => line === "> Task :companion:dependencies").length ===
      1,
    "Expected the actual :companion:dependencies task output",
  );
  requireCondition(
    lines.includes("Project ':companion'") &&
      lines.some((line) => /^BUILD SUCCESSFUL(?: |$)/.test(line)),
    "Dependency task must report the companion project and successful completion",
  );
  const starts = lines.flatMap((line, index) =>
    line.startsWith("debugRuntimeClasspath - ") ? [index] : [],
  );
  requireCondition(
    starts.length === 1,
    "Expected exactly one debugRuntimeClasspath dependency tree",
  );
  const start = starts[0] + 1;
  const end = lines.findIndex(
    (line, index) => index >= start && line.trim() === "",
  );
  const tree = lines.slice(start, end < 0 ? undefined : end);
  exact(
    tree,
    [
      "\\--- org.jetbrains.kotlin:kotlin-stdlib:2.3.10",
      "     \\--- org.jetbrains:annotations:13.0",
    ],
    "Actual debugRuntimeClasspath dependency graph",
  );
}

async function verifyInventory(inventory) {
  exact(inventory.schemaVersion, 1, "Inventory schema version");
  for (const [key, value] of Object.entries(application))
    exact(inventory.application?.[key], value, `Application ${key}`);
  requireCondition(
    Array.isArray(inventory.components) && inventory.components.length === 2,
    "Inventory must contain exactly the two resolved runtime dependencies",
  );
  exact(
    inventory.components.map((component) => component.coordinate).sort(),
    expectedComponents.map((component) => component.coordinate).sort(),
    "Inventory components",
  );
  for (const expected of expectedComponents) {
    const component = inventory.components.find(
      (item) => item.coordinate === expected.coordinate,
    );
    const [group, name, version] = expected.coordinate.split(":");
    exact(
      component.variant,
      expected.variant,
      `Inventory variant for ${expected.coordinate}`,
    );
    exact(
      component.purl,
      `pkg:maven/${group}/${name}@${version}`,
      `Package URL for ${expected.coordinate}`,
    );
    exact(
      component.licenseExpression,
      expected.licenseExpression,
      `License expression for ${expected.coordinate}`,
    );
    for (const [key, value] of Object.entries(expected.artifact))
      exact(
        component.artifact?.[key],
        value,
        `Inventory artifact ${key} for ${expected.coordinate}`,
      );
    mavenUrl(
      component.artifact.url,
      expected.coordinate,
      ".jar",
      "Runtime JAR URL",
    );
    for (const [kind, suffix] of [
      ["pom", ".pom"],
      ["sources", "-sources.jar"],
    ]) {
      validHash(component[kind]?.sha256, `${expected.coordinate} ${kind}`);
      exact(
        component[kind].sha256,
        expected.provenanceHashes[kind],
        `${expected.coordinate} ${kind} audited digest`,
      );
      mavenUrl(
        component[kind]?.url,
        expected.coordinate,
        suffix,
        `${kind} URL`,
      );
    }
    requireCondition(
      typeof component.copyright === "string" && component.copyright.trim(),
      `Missing copyright for ${expected.coordinate}`,
    );
    requireCondition(
      Array.isArray(component.embeddedSources),
      `Missing embedded source inventory for ${expected.coordinate}`,
    );
    for (const source of component.embeddedSources) {
      requireCondition(
        typeof source.name === "string" && source.name.trim(),
        "Missing embedded source name",
      );
      requireCondition(
        typeof source.sourcePath === "string" &&
          source.sourcePath &&
          !isAbsolute(source.sourcePath) &&
          !/[\\:]/.test(source.sourcePath) &&
          !source.sourcePath.split("/").includes(".."),
        "Embedded source paths must be upstream POSIX relative paths",
      );
      httpsUrl(source.sourceUrl, "Embedded source URL");
      exact(
        source.sourceUrl,
        component.sources.url,
        "Embedded source archive URL",
      );
      requireCondition(
        typeof source.copyright === "string" && source.copyright.trim(),
        "Missing embedded source copyright",
      );
      requireCondition(
        Object.hasOwn(embeddedLicenseFiles, source.licenseExpression),
        "Unknown embedded source license",
      );
      exact(
        source.licenseFile,
        embeddedLicenseFiles[source.licenseExpression],
        "Embedded source license file",
      );
    }
    if (name === "kotlin-stdlib") {
      for (const [key, value] of Object.entries(attributionIndex)) {
        exact(
          component.attributionIndex?.[key],
          value,
          `Kotlin attribution index ${key}`,
        );
      }
      const sourceIdentities = (sources) =>
        sources
          .map(({ name, sourcePath, licenseExpression }) => ({
            name,
            sourcePath,
            licenseExpression,
          }))
          .sort((a, b) => a.sourcePath.localeCompare(b.sourcePath));
      exact(
        sourceIdentities(component.embeddedSources),
        sourceIdentities(kotlinEmbeddedSources),
        "Kotlin embedded source identities and licenses",
      );
    } else exact(component.embeddedSources, [], "Annotations embedded sources");
  }
  const normalizeEdges = (edges) =>
    edges
      .map((edge) => ({ ref: edge.ref, dependsOn: [...edge.dependsOn].sort() }))
      .sort((a, b) => a.ref.localeCompare(b.ref));
  requireCondition(
    Array.isArray(inventory.dependencyEdges),
    "Missing inventory dependency graph",
  );
  exact(
    normalizeEdges(inventory.dependencyEdges),
    normalizeEdges(expectedEdges),
    "Inventory dependency graph",
  );
  requireCondition(
    Array.isArray(inventory.licenseFiles),
    "Missing license file inventory",
  );
  exact(
    inventory.licenseFiles.map((file) => file.path).sort(),
    Object.keys(licenseHashes).sort(),
    "License file inventory",
  );
  for (const file of inventory.licenseFiles) {
    validHash(file.sha256, `${file.path} inventory digest`);
    exact(file.sha256, licenseHashes[file.path], `${file.path} audited digest`);
    httpsUrl(file.sourceUrl, `${file.path} source URL`);
    exact(
      sha256(await readFile(join(noticesDir, file.path))),
      file.sha256,
      `${file.path} content digest`,
    );
  }
  const assetNames = [
    inventoryFilename,
    sbomFilename,
    ...Object.keys(licenseHashes),
  ];
  const foundNames = await readdir(noticesDir);
  requireCondition(
    foundNames.every((name) => assetNames.includes(name)),
    "Unexpected file in packaged runtime notices",
  );
}

function createSbom(inventory, inventoryBytes) {
  return {
    bomFormat: "CycloneDX",
    specVersion: "1.5",
    version: 1,
    metadata: {
      tools: [{ vendor: "Nexum", name: "verify-runtime-notices.mjs" }],
      component: {
        type: "application",
        "bom-ref": application.id,
        group: application.id,
        name: application.name,
        version: application.version,
      },
      properties: [
        { name: "nexum:applicationId", value: application.id },
        { name: "nexum:gradleConfiguration", value: configuration },
        {
          name: "nexum:resolutionProvenance",
          value:
            "Gradle ResolutionResult components/variants and resolvedArtifacts; actual :companion:dependencies --configuration debugRuntimeClasspath output; SHA-256 of the selected JAR bytes",
        },
        { name: "nexum:inventorySha256", value: sha256(inventoryBytes) },
        {
          name: "nexum:licenseFiles",
          value: JSON.stringify(
            inventory.licenseFiles
              .map(({ path, sha256, sourceUrl }) => ({
                path,
                sha256,
                sourceUrl,
              }))
              .sort((a, b) => a.path.localeCompare(b.path)),
          ),
        },
      ],
    },
    components: expectedComponents.map((expected) => {
      const component = inventory.components.find(
        (item) => item.coordinate === expected.coordinate,
      );
      const [group, name, version] = component.coordinate.split(":");
      return {
        type: "library",
        "bom-ref": component.coordinate,
        group,
        name,
        version,
        purl: component.purl,
        hashes: [{ alg: "SHA-256", content: component.artifact.sha256 }],
        licenses: [{ expression: component.licenseExpression }],
        copyright: component.copyright,
        externalReferences: [
          { type: "vcs", url: expected.projectUrl },
          ...(name === "kotlin-stdlib"
            ? [
                {
                  type: "license",
                  url: attributionIndex.url,
                  comment:
                    "Versioned upstream attribution index for embedded third-party sources",
                  hashes: [
                    {
                      alg: "SHA-256",
                      content: attributionIndex.sha256,
                    },
                  ],
                },
              ]
            : []),
          ...[
            ["artifact", "Resolved runtime JAR"],
            ["pom", "Maven Central POM"],
            ["sources", "Maven Central source archive"],
          ].map(([key, comment]) => ({
            type: "distribution",
            url: component[key].url,
            comment,
            hashes: [{ alg: "SHA-256", content: component[key].sha256 }],
          })),
        ],
        properties: [
          { name: "nexum:gradleVariant", value: component.variant },
          {
            name: "nexum:artifactFilename",
            value: component.artifact.filename,
          },
          {
            name: "nexum:artifactSize",
            value: String(component.artifact.size),
          },
          {
            name: "nexum:embeddedSources",
            value: JSON.stringify(
              component.embeddedSources.map(
                ({
                  name,
                  sourcePath,
                  sourceUrl,
                  licenseExpression,
                  copyright,
                  licenseFile,
                }) => ({
                  name,
                  sourcePath,
                  sourceUrl,
                  licenseExpression,
                  copyright,
                  licenseFile,
                }),
              ),
            ),
          },
        ],
      };
    }),
    dependencies: expectedEdges,
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const [resolvedBytes, dependencyBytes, inventoryBytes] = await Promise.all([
    readFile(args["--resolved"]),
    readFile(args["--dependencies"]),
    readFile(join(noticesDir, inventoryFilename)),
  ]);
  await verifyResolved(JSON.parse(resolvedBytes));
  verifyDependencyTree(dependencyBytes.toString("utf8"));
  const inventory = JSON.parse(inventoryBytes);
  await verifyInventory(inventory);
  const sbomBytes = Buffer.from(
    `${JSON.stringify(createSbom(inventory, inventoryBytes), null, 2)}\n`,
  );
  if (args["--write-sbom"])
    await writeFile(join(noticesDir, sbomFilename), sbomBytes);
  else
    requireCondition(
      (await readFile(join(noticesDir, sbomFilename))).equals(sbomBytes),
      "Packaged SBOM is stale; regenerate with --write-sbom after auditing the runtime inventory",
    );
  const report = {
    ok: true,
    configuration,
    components: expectedComponents.map(
      ({ coordinate, variant, artifact, licenseExpression }) => ({
        coordinate,
        variant,
        ...artifact,
        licenseExpression,
      }),
    ),
    licenseFiles: Object.keys(licenseHashes).length,
    sbom: {
      format: "CycloneDX",
      specVersion: "1.5",
      sha256: sha256(sbomBytes),
      size: sbomBytes.length,
      written: !!args["--write-sbom"],
    },
  };
  if (args["--apk"]) {
    const apkPath = resolve(args["--apk"]);
    requireCondition(
      (await stat(apkPath)).isFile(),
      "APK must be a regular file",
    );
    const apkBytes = await readFile(apkPath);
    const names = [
      inventoryFilename,
      sbomFilename,
      ...Object.keys(licenseHashes),
    ].sort();
    for (const name of names) {
      const apkAsset = execFileSync(
        "/usr/bin/unzip",
        ["-p", apkPath, `assets/third-party-notices/${name}`],
        { maxBuffer: 4 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] },
      );
      requireCondition(
        apkAsset.equals(await readFile(join(noticesDir, name))),
        `APK notice asset differs from source: ${name}`,
      );
    }
    report.apk = {
      sha256: sha256(apkBytes),
      size: apkBytes.length,
      verifiedAssets: names.length,
    };
  }
  console.log(JSON.stringify(report, null, 2));
}

main().catch((error) => {
  console.log(JSON.stringify({ ok: false, error: error.message }, null, 2));
  process.exitCode = 1;
});
