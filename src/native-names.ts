export const SDK_PACKAGE = "@aetherpush/react-native-code-push";
export const PLUGIN_PACKAGE = "@aetherpush/expo-code-push-plugin";
export const LEGACY_SDK_PACKAGE = "react-native-code-push";
export const EXPO_UPDATES_PACKAGE = "expo-updates";

export const IOS_PLIST_KEYS = {
  deploymentKey: ["CodePushDeploymentKey", "AetherDeploymentKey"],
  serverUrl: ["CodePushServerURL", "AetherServerURL"],
} as const;

export const ANDROID_STRING_NAMES = {
  deploymentKey: ["CodePushDeploymentKey", "AetherDeploymentKey"],
  serverUrl: ["CodePushServerUrl", "AetherServerUrl"],
} as const;

export const PLUGIN_PROPS = { ios: "iosDeploymentKey", android: "androidDeploymentKey" } as const;

export const MINIMUM_REACT_NATIVE = { major: 0, minor: 76 } as const;

export const DEFAULT_SERVER_URL = "https://api.aetherpush.com";

export const KEY_PLACEHOLDERS = {
  ios: "PASTE.AETHER.IOS.DEPLOYMENT.KEY",
  android: "PASTE.AETHER.ANDROID.DEPLOYMENT.KEY",
} as const;

export const DOC_PLACEHOLDERS = ["YOUR_DEPLOYMENT_KEY", "DeploymentKey", "your-ios-deployment-key", "your-android-deployment-key"] as const;

export const UPSTREAM_SOURCE_CHECKS = [
  { upstream: "sdk", path: "README.md", needles: [`<string>${DOC_PLACEHOLDERS[0]}</string>`] },
  { upstream: "plugin", path: "README.md", needles: [`"${DOC_PLACEHOLDERS[2]}"`, `"${DOC_PLACEHOLDERS[3]}"`] },
  {
    upstream: "sdk",
    path: "ios/CodePush/CodePushConfig.m",
    needles: [
      `@"${IOS_PLIST_KEYS.deploymentKey[0]}"`,
      `@"${IOS_PLIST_KEYS.deploymentKey[1]}"`,
      `@"${IOS_PLIST_KEYS.serverUrl[0]}"`,
      `@"${IOS_PLIST_KEYS.serverUrl[1]}"`,
    ],
  },
  {
    upstream: "sdk",
    path: "ios/CodePush/CodePush.h",
    needles: ["+ (NSURL *)bundleURL;", "bundleURLForResource"],
  },
  {
    upstream: "sdk",
    path: "android/src/main/java/com/microsoft/codepush/react/CodePush.java",
    needles: [
      `getPropertyFromStrings("CodePush" + propertyName, propertyName)`,
      `getPropertyFromStrings("Aether" + propertyName, propertyName)`,
      `getCustomPropertyFromStringsIfExist("DeploymentKey")`,
      `getCustomPropertyFromStringsIfExist("ServerUrl")`,
      "public static String getJSBundleFile()",
    ],
  },
  { upstream: "sdk", path: "android/codepush.gradle", needles: [] },
  { upstream: "sdk", path: "package.json", needles: [`"name": "${SDK_PACKAGE}"`, `"react-native": ">=0.76.0"`] },
  {
    upstream: "plugin",
    path: "src/props.ts",
    needles: [PLUGIN_PROPS.ios, PLUGIN_PROPS.android, "must differ"],
  },
  { upstream: "plugin", path: "src/expoUpdates.ts", needles: [EXPO_UPDATES_PACKAGE] },
  { upstream: "plugin", path: "package.json", needles: [`"name": "${PLUGIN_PACKAGE}"`] },
] as const;
