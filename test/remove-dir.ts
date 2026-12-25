import { rmSync } from "fs";

/**
 * Removes a test's directory. Windows refuses (EBUSY) while a process that ran in it is still ending, a
 * background check for updates for one: tried again for up to 15 s.
 */
export async function removeDir(dir: string) {
  for (const end = Date.now() + 15_000; ; await Bun.sleep(100)) {
    try {
      return rmSync(dir, { recursive: true, force: true });
    } catch (error) {
      if (Date.now() > end) throw error;
    }
  }
}
