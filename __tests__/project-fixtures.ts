import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

export function deploymentKey(): string {
  return randomBytes(32).toString("base64url");
}

export function apiKeyLike(): string {
  return `aether_sk_live_${randomBytes(18).toString("hex")}`;
}

export function tempRoot(prefix = "aether-mcp-project-"): { root: string; cleanUp: () => void } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  return { root, cleanUp: () => rmSync(root, { recursive: true, force: true }) };
}

export function writeFiles(root: string, files: Record<string, string>): void {
  for (const [relative, text] of Object.entries(files)) {
    const target = join(root, ...relative.split("/"));
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, text);
  }
}

export function packageManifest(name: string, version: string): string {
  return JSON.stringify({ name, version });
}

export function infoPlist(entries: Record<string, string>): string {
  const body = Object.entries(entries)
    .map(([key, value]) => `  <key>${key}</key>\n  <string>${value}</string>`)
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0">\n<dict>\n${body}\n</dict>\n</plist>\n`;
}

export function stringsXml(entries: Record<string, string>): string {
  const body = Object.entries(entries)
    .map(([name, value]) => `  <string moduleConfig="true" name="${name}">${value}</string>`)
    .join("\n");
  return `<resources>\n  <string name="app_name">Shop</string>\n${body}\n</resources>\n`;
}

export interface BareOptions {
  iosKey?: string;
  androidKey?: string;
  reactNativeVersion?: string;
  appName?: string;
  extra?: Record<string, string>;
}

export function bareProject(root: string, options: BareOptions = {}): void {
  const iosKey = options.iosKey ?? deploymentKey();
  const androidKey = options.androidKey ?? deploymentKey();
  writeFiles(root, {
    "package.json": JSON.stringify({
      name: "shop",
      dependencies: { "react-native": options.reactNativeVersion ?? "0.86.0", "@aetherpush/react-native-code-push": "1.3.3" },
    }),
    "app.json": JSON.stringify({ name: options.appName ?? "Shop", displayName: "Shop" }),
    "node_modules/react-native/package.json": packageManifest("react-native", options.reactNativeVersion ?? "0.86.0"),
    "node_modules/@aetherpush/react-native-code-push/package.json": packageManifest("@aetherpush/react-native-code-push", "1.3.3"),
    "index.js": 'import { AppRegistry } from "react-native";\nimport App from "./App";\nAppRegistry.registerComponent("Shop", () => App);\n',
    "App.tsx": 'import CodePush from "@aetherpush/react-native-code-push";\nfunction App() { return null; }\nexport default CodePush(App);\n',
    "ios/Shop/Info.plist": infoPlist({ CFBundleName: "Shop", CodePushDeploymentKey: iosKey }),
    "ios/Shop/AppDelegate.swift":
      "import CodePush\nclass AppDelegate {\n  override func bundleURL() -> URL? {\n  #if DEBUG\n    return nil\n  #else\n    return CodePush.bundleURL()\n  #endif\n  }\n}\n",
    "android/app/build.gradle":
      'apply plugin: "com.android.application"\napply from: "../../node_modules/@aetherpush/react-native-code-push/android/codepush.gradle"\n',
    "android/app/src/main/res/values/strings.xml": stringsXml({ CodePushDeploymentKey: androidKey }),
    "android/app/src/main/java/com/shop/MainApplication.kt":
      "import com.microsoft.codepush.react.CodePush\nclass MainApplication {\n  override fun getJSBundleFile(): String = CodePush.getJSBundleFile()\n}\n",
    ...options.extra,
  });
}

export function expoProject(root: string, props: Record<string, string>, extra: Record<string, string> = {}): void {
  writeFiles(root, {
    "package.json": JSON.stringify({
      name: "shop-expo",
      dependencies: { expo: "~57.0.0", "react-native": "0.86.0", "@aetherpush/react-native-code-push": "1.3.3" },
    }),
    "app.json": JSON.stringify({ expo: { name: "Shop", plugins: [["@aetherpush/expo-code-push-plugin", props]] } }),
    "node_modules/react-native/package.json": packageManifest("react-native", "0.86.0"),
    "node_modules/@aetherpush/react-native-code-push/package.json": packageManifest("@aetherpush/react-native-code-push", "1.3.3"),
    "app/_layout.tsx": 'import CodePush from "@aetherpush/react-native-code-push";\nexport default CodePush(function Layout() { return null; });\n',
    ...extra,
  });
}
