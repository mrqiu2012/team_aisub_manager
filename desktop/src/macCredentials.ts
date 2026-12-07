import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const macCredentialPrefix = "mac-v1:";

// The local key is owned by this OS user. Never silently replace a missing key
// when previously sealed credentials exist.
export function macStorageKey(profile: string, create: boolean): Buffer {
  const directory = join(profile, "credentials");
  if (create) mkdirSync(directory, { recursive: true, mode: 0o700 });
  const info = lstatSync(directory);
  if (!info.isDirectory() || info.uid !== process.getuid!() || (info.mode & 0o077) !== 0)
    throw Error("智订阅凭据目录权限异常");
  const file = join(directory, "storage.key");
  if (create) {
    const temp = join(directory, randomUUID());
    writeFileSync(temp, randomBytes(32), { flag: "wx", mode: 0o600 });
    try {
      // Publish a completely written key without overwriting another process's key.
      linkSync(temp, file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    } finally {
      unlinkSync(temp);
    }
  }
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size !== 32 || stat.uid !== process.getuid!() || (stat.mode & 0o077) !== 0)
      throw Error("智订阅凭据文件无效");
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}

export function sealMacCredential(text: string, key: Buffer) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  const data = Buffer.concat([cipher.update(text, "utf8"), cipher.final()]);
  return macCredentialPrefix + Buffer.concat([nonce, cipher.getAuthTag(), data]).toString("base64");
}

export function openMacCredential(value: string, key: Buffer) {
  if (!value.startsWith(macCredentialPrefix)) throw Error("旧版设备凭据尚未升级");
  const data = Buffer.from(value.slice(macCredentialPrefix.length), "base64");
  const cipher = createDecipheriv("aes-256-gcm", key, data.subarray(0, 12));
  cipher.setAuthTag(data.subarray(12, 28));
  return Buffer.concat([cipher.update(data.subarray(28)), cipher.final()]).toString("utf8");
}
