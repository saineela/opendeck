import { spawn } from "node:child_process";
import { mkdir, readdir, rename, rm, stat, utimes } from "node:fs/promises";
import path from "node:path";
import { logger } from "../logger.js";

/**
 * yt-dlp fallback for capped tracks.
 *
 * Some signed tracks serve only their first megabyte to this server and answer
 * 403 past it, whatever token is attached. yt-dlp negotiates its own client and
 * signature and re-resolves on refusal, so it can pull the whole file. It runs
 * next to the bundled PO token provider on loopback and writes into the data
 * volume, where the relay serves it like any other source.
 *
 * The cache is bounded by total size (`AUDIO_CACHE_MAX_BYTES`, default 2 GiB).
 * When a new file pushes it over the limit, the least recently accessed files
 * are removed first. Serving a file updates its modification time, which is
 * the recency key.
 */

const CACHE_DIR = path.join(process.env.DATA_DIR?.trim() || "/data", "audio-cache");
const POT_BASE_URL = process.env.POT_PROVIDER_URL?.trim() || "http://127.0.0.1:4416";
export const LOCAL_AUDIO_PREFIX = "odk-local://audio/";
const DEFAULT_CACHE_MAX_BYTES = 2 * 1024 * 1024 * 1024;

const inFlight = new Map<string, Promise<string | null>>();

export function audioCacheMaxBytes(): number {
  const raw = process.env.AUDIO_CACHE_MAX_BYTES?.trim();
  const parsed = raw ? Number(raw) : Number.NaN;
  return Number.isFinite(parsed) && parsed > 0
    ? Math.floor(parsed)
    : DEFAULT_CACHE_MAX_BYTES;
}

export function localAudioUrl(videoId: string): string {
  return `${LOCAL_AUDIO_PREFIX}${videoId}`;
}

export function cachedAudioPath(videoId: string): string {
  return path.join(CACHE_DIR, `${videoId}.m4a`);
}

/** Marks a cached file as recently used for LRU eviction. */
export async function touchCachedAudio(videoId: string): Promise<void> {
  try {
    const now = new Date();
    await utimes(cachedAudioPath(videoId), now, now);
  } catch {
    // Missing or unreadable file: the stream handler reports it.
  }
}

interface CacheFile {
  filePath: string;
  size: number;
  mtimeMs: number;
}

async function pruneOnce(
  cacheDir: string,
  maxBytes: number,
  protectPath: string | undefined,
): Promise<number> {
  let names: string[];
  try {
    names = await readdir(cacheDir);
  } catch {
    return 0;
  }

  const protectedResolved = protectPath ? path.resolve(protectPath) : null;
  const files: CacheFile[] = [];
  for (const name of names) {
    if (!name.endsWith(".m4a")) continue;
    const filePath = path.join(cacheDir, name);
    const info = await stat(filePath).catch(() => null);
    if (!info || !info.isFile()) continue;
    files.push({ filePath, size: info.size, mtimeMs: info.mtimeMs });
  }

  let totalBytes = files.reduce((sum, file) => sum + file.size, 0);
  if (totalBytes <= maxBytes) return 0;

  files.sort((a, b) => a.mtimeMs - b.mtimeMs);
  let removed = 0;
  for (const file of files) {
    if (totalBytes <= maxBytes) break;
    if (protectedResolved && path.resolve(file.filePath) === protectedResolved) continue;
    try {
      await rm(file.filePath, { force: true });
    } catch (error) {
      logger.warn("media.ytdlp cache evict failed", {
        file: path.basename(file.filePath),
        error: error instanceof Error ? error.message : String(error),
      });
      continue;
    }
    totalBytes -= file.size;
    removed += 1;
    logger.info("media.ytdlp cache evict", {
      file: path.basename(file.filePath),
      bytes: file.size,
      remainingBytes: totalBytes,
    });
  }
  return removed;
}

let pruneQueue: Promise<void> = Promise.resolve();

/**
 * Removes least recently used cached audio until the directory fits `maxBytes`.
 * Runs one at a time so concurrent downloads cannot prune each other's files.
 * `protectPath` keeps the file just downloaded even if it alone is over the limit.
 */
export function pruneAudioCache(
  cacheDir = CACHE_DIR,
  maxBytes = audioCacheMaxBytes(),
  protectPath?: string,
): Promise<number> {
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) return Promise.resolve(0);
  const run = pruneQueue.then(
    () => pruneOnce(cacheDir, maxBytes, protectPath),
    () => pruneOnce(cacheDir, maxBytes, protectPath),
  );
  pruneQueue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

function runYtDlp(videoId: string, outPath: string, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn(
      "yt-dlp",
      [
        "-f",
        "140/bestaudio[ext=m4a]/bestaudio",
        "--no-playlist",
        "--no-warnings",
        "--no-progress",
        "--no-part",
        "-o",
        outPath,
        "--extractor-args",
        `youtubepot-bgutilhttp:base_url=${POT_BASE_URL}`,
        `https://music.youtube.com/watch?v=${videoId}`,
      ],
      { stdio: ["ignore", "ignore", "pipe"] },
    );
    let stderr = "";
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString()).slice(-2000);
    });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
    }, timeoutMs);
    child.on("error", (error) => {
      clearTimeout(timer);
      logger.warn("media.ytdlp spawn failed", { videoId, error: error.message });
      resolve(false);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        logger.warn("media.ytdlp exit", { videoId, code, stderr: stderr.slice(-500) });
      }
      resolve(code === 0);
    });
  });
}

export async function downloadAudioForLocalPlayback(
  videoId: string,
  timeoutMs = 150_000,
): Promise<string | null> {
  if (!/^[A-Za-z0-9_-]{11}$/.test(videoId)) return null;
  const target = cachedAudioPath(videoId);
  try {
    const existing = await stat(target);
    if (existing.size > 0) return target;
  } catch {
    // not cached yet
  }
  const running = inFlight.get(videoId);
  if (running) return running;

  const job = (async () => {
    try {
      await mkdir(CACHE_DIR, { recursive: true });
      const temp = path.join(CACHE_DIR, `${videoId}.${process.pid}.${Date.now()}.part`);
      const ok = await runYtDlp(videoId, temp, timeoutMs);
      if (!ok) {
        await rm(temp, { force: true });
        return null;
      }
      const size = (await stat(temp)).size;
      if (size <= 0) {
        await rm(temp, { force: true });
        return null;
      }
      await rename(temp, target);
      logger.info("media.ytdlp cached", { videoId, bytes: size });
      try {
        await pruneAudioCache(CACHE_DIR, audioCacheMaxBytes(), target);
      } catch (error) {
        logger.warn("media.ytdlp cache prune failed", {
          videoId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      return target;
    } catch (error) {
      logger.warn("media.ytdlp failed", {
        videoId,
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    } finally {
      inFlight.delete(videoId);
    }
  })();
  inFlight.set(videoId, job);
  return job;
}
