// Build a per-user Windows installer from the packaged Windows client.
import { readdir, readFile, writeFile, mkdtemp, mkdir, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
const root = fileURLToPath(new URL("../", import.meta.url));
const out = path.join(root, "desktop", "out");
const source = path.join(out, "Team AI Inventory-win32-x64");
const { version, productName } = JSON.parse(
  await readFile(path.join(root, "desktop/package.json"), "utf8"),
);
await mkdir(path.join(root, ".local"), { recursive: true });
const stage = await mkdtemp(path.join(root, ".local", "installer-"));
const files = [],
  dirs = [];
async function walk(relative) {
  const items = await readdir(path.join(source, relative), {
    withFileTypes: true,
  });
  for (const item of items) {
    const sub = path.join(relative, item.name);
    if (item.isDirectory()) {
      await walk(sub);
      dirs.push(sub);
    } else files.push(sub);
  }
}
function nsis(p) {
  return p
    .split(path.sep)
    .join("\\")
    .replaceAll("$", "$$")
    .replaceAll('"', '$\\"');
}
try {
  await walk("");
  const setup = path.join(
    out,
    `Team-AI-Inventory-${version}-win-x64-setup.exe`,
  );
  const lines = [
    "Unicode true",
    "RequestExecutionLevel user",
    "SetCompressor zlib",
    `Name "${productName}"`,
    `OutFile "${setup}"`,
    'InstallDir "$LOCALAPPDATA\\Programs\\TeamAIInventory"',
    `!define MUI_ICON "${path.join(root, "desktop", "icons", "brand.ico")}"`,
    `!define MUI_UNICON "${path.join(root, "desktop", "icons", "brand.ico")}"`,
    '!include "MUI2.nsh"',
    "!insertmacro MUI_PAGE_INSTFILES",
    "!insertmacro MUI_UNPAGE_CONFIRM",
    "!insertmacro MUI_UNPAGE_INSTFILES",
    '!insertmacro MUI_LANGUAGE "SimpChinese"',
    "Section",
    "SetShellVarContext current",
    'SetOutPath "$INSTDIR"',
    `File /r "${source}/*"`,
    'WriteUninstaller "$INSTDIR\\Uninstall.exe"',
    `CreateShortcut "$SMPROGRAMS\\${productName}.lnk" "$INSTDIR\\TeamAIInventory.exe"`,
    'Delete "$SMPROGRAMS\\团队 AI 台账.lnk"',
    `WriteRegStr HKCU "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\TeamAIInventory" "DisplayName" "${productName}"`,
    'WriteRegStr HKCU "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\TeamAIInventory" "UninstallString" \'"$INSTDIR\\Uninstall.exe"\'',
    "SectionEnd",
    'Section "Uninstall"',
    "SetShellVarContext current",
    ...files.map((p) => `Delete "$INSTDIR\\${nsis(p)}"`),
    ...dirs.map((p) => `RMDir "$INSTDIR\\${nsis(p)}"`),
    'Delete "$INSTDIR\\Uninstall.exe"',
    'RMDir "$INSTDIR"',
    `Delete "$SMPROGRAMS\\${productName}.lnk"`,
    'DeleteRegKey HKCU "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\TeamAIInventory"',
    "SectionEnd",
  ];
  const spec = path.join(stage, "client.nsi");
  await writeFile(spec, "\uFEFF" + lines.join("\n"));
  execFileSync("makensis", ["-V2", spec], {
    stdio: "inherit",
    env:
      process.platform === "darwin"
        ? { ...process.env, LC_ALL: "en_US.UTF-8" }
        : process.env,
  });
  console.log(setup);
} finally {
  await rm(stage, { recursive: true, force: true });
}
