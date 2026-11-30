import { chmod, mkdir, stat } from "node:fs/promises";

/**
 * Creates the home folder if needed and makes it private (macOS and Linux).
 * Returns warnings for the user, if any
 */
export async function prepareHome(home: string, platform: NodeJS.Platform = process.platform): Promise<string[]> {
  await mkdir(home, { recursive: true, mode: 0o700 });
  const warnings: string[] = [];

  // Windows doesn't use these permission bits; a user's home folder is private there
  if (platform !== "win32") {
    const { mode } = await stat(home);
    if ((mode & 0o077) !== 0) {
      try {
        await chmod(home, 0o700);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== "EPERM" && code !== "EACCES") throw err;
        warnings.push(`Couldn't make ${home} private (${code}). Run: chmod 700 ${home}`);
      }
    }
  }
  return warnings;
}