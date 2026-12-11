const {
  withAppBuildGradle,
  withGradleProperties,
  withProjectBuildGradle,
} = require("expo/config-plugins");

const GRADLE_PROPERTIES = {
  "org.gradle.parallel": "true",
  "org.gradle.workers.max": "2",
  "org.gradle.caching": "true",
  "org.gradle.daemon": "true",
  "org.gradle.vfs.watch": "true",
  "kotlin.incremental": "true",
  "kotlin.daemon.jvmargs": "-Xmx1024m",
  "android.enablePngCrunchInReleaseBuilds": "false",
  reactNativeArchitectures: "arm64-v8a",
  rnllamaBuildFromSource: "false",
  rnllamaVariants:
    "rnllama,rnllama_v8_2_dotprod_i8mm,rnllama_v8_2_dotprod_i8mm_hexagon_opencl",
};

const CMAKE_SERIAL_SNIPPET = `abstract class CmakeSerialBuildService implements org.gradle.api.services.BuildService<org.gradle.api.services.BuildServiceParameters.None> {}

def cmakeSerialService = gradle.sharedServices.registerIfAbsent("cmakeSerialBuildService", CmakeSerialBuildService) {
  maxParallelUsages.set(1)
}

subprojects { subproject ->
  if (subproject.name == "llama.rn") {
    // Override llama.rn's subproject gradle.properties (rnllamaBuildFromSource=true) so plain
    // \`./gradlew assembleRelease\` uses shipped prebuilt jniLibs unless -PforceRnllamaFromSource=true.
    if ((rootProject.findProperty("forceRnllamaFromSource") ?: "false").toString() != "true") {
      subproject.ext.set("rnllamaBuildFromSource", (rootProject.findProperty("rnllamaBuildFromSource") ?: "false").toString())
    }
    subproject.afterEvaluate {
      if (subproject.plugins.hasPlugin("com.android.library")) {
        subproject.android.defaultConfig.externalNativeBuild.cmake.arguments(
          "-DCMAKE_JOB_POOLS=compile=4;link=1",
          "-DCMAKE_JOB_POOL_COMPILE=compile",
          "-DCMAKE_JOB_POOL_LINK=link"
        )
      }
    }
  }

  subproject.tasks.configureEach { task ->
    if (task.name.startsWith("buildCMake") || task.name.startsWith("configureCMake")) {
      task.usesService(cmakeSerialService)
    }
  }
}

`;

const LINT_BLOCK_SNIPPET = `    lint {
        checkReleaseBuilds false
        abortOnError false
    }
`;

const JNILIBS_FILTER_SNIPPET = `            def configuredLlamaVariants = (findProperty('rnllamaVariants') ?: '').toString()
                .split(',')
                .collect { it.trim() }
                .findAll { !it.isEmpty() }
            if (!configuredLlamaVariants.isEmpty()) {
                [
                    "rnllama_v8",
                    "rnllama_v8_2",
                    "rnllama_v8_2_dotprod",
                    "rnllama_v8_2_i8mm",
                    "rnllama_v8_2_dotprod_i8mm",
                    "rnllama_v8_2_dotprod_i8mm_hexagon_opencl",
                ].each { variantName ->
                    if (!configuredLlamaVariants.contains(variantName)) {
                        excludes += "**/lib\${variantName}.so"
                    }
                }
            }`;

function upsertGradleProperty(props, key, value) {
  const existing = props.find(
    (item) => item.type === "property" && item.key === key,
  );
  if (existing) {
    existing.value = value;
  } else {
    props.push({ type: "property", key, value });
  }
}

/**
 * Persist Android release build speed optimizations across `expo prebuild`:
 * - Use llama.rn's prebuilt jniLibs instead of compiling ~450 C++ files from source.
 * - Serialize CMake tasks on 8 GB hosts so concurrent Ninja builds do not thrash swap.
 * - Disable release vital lint and PNG crunching, and exclude unused llama.rn variants.
 */
module.exports = function withFastAndroidBuild(config) {
  config = withGradleProperties(config, (config) => {
    for (const [key, value] of Object.entries(GRADLE_PROPERTIES)) {
      upsertGradleProperty(config.modResults, key, value);
    }
    return config;
  });

  config = withProjectBuildGradle(config, (config) => {
    let contents = config.modResults.contents;
    if (!contents.includes("cmakeSerialBuildService")) {
      const anchor = 'apply plugin: "expo-root-project"';
      if (contents.includes(anchor)) {
        contents = contents.replace(anchor, `${CMAKE_SERIAL_SNIPPET}${anchor}`);
      } else {
        contents = `${contents}\n${CMAKE_SERIAL_SNIPPET}`;
      }
      config.modResults.contents = contents;
    }
    return config;
  });

  config = withAppBuildGradle(config, (config) => {
    let contents = config.modResults.contents;

    if (!contents.includes("checkReleaseBuilds false")) {
      const pkgAnchor = "    packagingOptions {";
      if (contents.includes(pkgAnchor)) {
        contents = contents.replace(
          pkgAnchor,
          `${LINT_BLOCK_SNIPPET}${pkgAnchor}`,
        );
      }
    }

    if (!contents.includes("configuredLlamaVariants")) {
      const jniAnchor =
        "useLegacyPackaging enableLegacyPackaging.toBoolean()";
      if (contents.includes(jniAnchor)) {
        contents = contents.replace(
          jniAnchor,
          `${jniAnchor}\n${JNILIBS_FILTER_SNIPPET}`,
        );
      }
    }

    config.modResults.contents = contents;
    return config;
  });

  return config;
};
