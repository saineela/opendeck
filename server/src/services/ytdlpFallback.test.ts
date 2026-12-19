import { mkdtemp, readdir, stat, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { pruneAudioCache } from "./ytdlpFallback.js";

const dirs: string[] = [];

async function makeCacheDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "opendeck-audio-cache-"));
  dirs.push(dir);
  return dir;
}

async function writeCachedFile(
  dir: string,
  name: string,
  bytes: number,
  mtimeSeconds: number,
): Promise<string> {
  const filePath = path.join(dir, name);
  await writeFile(filePath, Buffer.alloc(bytes, 1));
  const when = new Date(mtimeSeconds * 1000);
  await utimes(filePath, when, when);
  return filePath;
}

describe("pruneAudioCache", () => {
  afterEach(async () => {
    const { rm } = await import("node:fs/promises");
    await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });

  it("evicts least recently used files until the size fits", async () => {
    const dir = await makeCacheDir();
    await writeCachedFile(dir, "aaaaaaaaaaa.m4a", 100, 1_000);
    await writeCachedFile(dir, "bbbbbbbbbbb.m4a", 100, 2_000);
    await writeCachedFile(dir, "ccccccccccc.m4a", 100, 3_000);
    await writeCachedFile(dir, "ddddddddddd.m4a", 100, 4_000);

    const removed = await pruneAudioCache(dir, 250);

    expect(removed).toBe(2);
    const files = (await readdir(dir)).sort();
    expect(files).toEqual(["ccccccccccc.m4a", "ddddddddddd.m4a"]);
  });

  it("keeps the just-downloaded file even if it alone exceeds the limit", async () => {
    const dir = await makeCacheDir();
    await writeCachedFile(dir, "aaaaaaaaaaa.m4a", 100, 1_000);
    const protectedPath = await writeCachedFile(dir, "bbbbbbbbbbb.m4a", 400, 500);

    const removed = await pruneAudioCache(dir, 200, protectedPath);

    expect(removed).toBe(1);
    expect(await readdir(dir)).toEqual(["bbbbbbbbbbb.m4a"]);
    expect((await stat(protectedPath)).size).toBe(400);
  });

  it("ignores temporary .part downloads and leaves the cache alone when under limit", async () => {
    const dir = await makeCacheDir();
    await writeCachedFile(dir, "aaaaaaaaaaa.m4a", 100, 1_000);
    await writeFile(path.join(dir, "bbbbbbbbbbb.123.456.part"), Buffer.alloc(500));

    const removed = await pruneAudioCache(dir, 1_000);

    expect(removed).toBe(0);
    const files = (await readdir(dir)).sort();
    expect(files).toEqual(["aaaaaaaaaaa.m4a", "bbbbbbbbbbb.123.456.part"]);
  });
});
