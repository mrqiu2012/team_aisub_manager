// Bundle only compiled application files. All staging and output stay in this project.
import { mkdtemp, mkdir, cp, writeFile, rename, rm } from "node:fs/promises";
import { existsSync, createReadStream } from "node:fs";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { createRequire } from "node:module";
const root = fileURLToPath(new URL("../", import.meta.url));
const desk = path.join(root, "desktop");
const require = createRequire(path.join(desk, "package.json"));
const { packager } = await import(require.resolve("@electron/packager"));
const pkg = require("./package.json");
const platform = process.argv[2] || process.platform,
  arch = process.argv[3] || process.arch;
const local = path.join(root, ".local");
await mkdir(local, { recursive: true });
const source = await mkdtemp(path.join(local, "bundle-"));
try {
  for (const name of ["build", "dist"])
    await cp(path.join(desk, name), path.join(source, name), {
      recursive: true,
    });
  await cp(path.join(root, "scripts", "antigravity-account-status.py"),
    path.join(source, "antigravity-account-status.py"));
  await writeFile(
    path.join(source, "package.json"),
    JSON.stringify({
      name: pkg.name,
      version: pkg.version,
      main: pkg.main,
      productName: pkg.productName,
    }),
  );
  if (process.env.TEAM_SERVER_URL) {
    const server = new URL(process.env.TEAM_SERVER_URL);
    if (server.protocol !== "https:" || server.username || server.password ||
        server.pathname !== "/" || server.search || server.hash)
      throw Error("请将 TEAM_SERVER_URL 设为公司 HTTPS 服务地址");
    await writeFile(path.join(source, "team-server.json"), JSON.stringify({url:server.origin}));
  }
  const version = require("electron/package.json").version;
  const options = {
    dir: source,
    out: path.join(desk, "out"),
    tmpdir: false,
    name: "Team AI Inventory",
    appBundleId: "com.teamai.inventory",
    executableName: "TeamAIInventory",
    icon: path.join(desk, "icons", "brand"),
    ...(platform === "win32" && {
      win32metadata: { ProductName: pkg.productName, FileDescription: pkg.productName },
    }),
    platform,
    arch,
    electronVersion: version,
    prune: false,
    asar: false,
    overwrite: true,
  };
  const archiveName = `electron-v${version}-${platform}-${arch}.zip`;
  const archive = path.join(local, archiveName);
  if (existsSync(archive)) {
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(archive)) hash.update(chunk);
    if (hash.digest("hex") !== require("electron/checksums.json")[archiveName])
      throw Error("Electron 运行时校验失败");
    options.electronZipDir = local;
  }
  const outputs = await packager(options);
  if (platform === "darwin" && process.platform === "darwin") {
    for (const output of outputs) {
      const original = path.join(output, options.name + ".app");
      const bundle = path.join(output, pkg.productName + ".app");
      // Electron uses CFBundleName to locate its matching helper executables.
      execFileSync("/usr/bin/plutil", [
        "-replace", "CFBundleDisplayName", "-string", pkg.productName,
        path.join(original, "Contents", "Info.plist"),
      ]);
      await rename(original, bundle);
      execFileSync("/usr/bin/codesign", [
        "--force",
        "--deep",
        "--sign",
        "-",
        bundle,
      ]);
      execFileSync("/usr/bin/codesign", [
        "--verify",
        "--deep",
        "--strict",
        bundle,
      ]);
    }
  }
  console.log(outputs.join("\n"));
} finally {
  await rm(source, { recursive: true, force: true });
}
