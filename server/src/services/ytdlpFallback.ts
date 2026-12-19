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
/** Streams straight from yt-dlp stdout when the file cannot be cached. */
export const LOCAL_PROXY_PREFIX = "odk-ytdlp://audio/";
const DEFAULT_CACHE_MAX_BYTES = 2 * 1024 * 1024 * 1024;

const inFlight = new Map<string, Promise<string | null>>();

export function audioCacheMaxBytes(): number {
  const raw = process.env.AUDIO_CACHE_MAX_BYTES?.trim();
  const parsed = raw ? Number(raw) : Number.NaN;
  return Number.isFinite(parsed) && parsed > 0
    ? Math.floor(parsed)
    : DEFAULT_CACHE_MAX_BYTES;
}

export function audioCacheDir(): string {
  return CACHE_DIR;
}

export function localAudioUrl(videoId: string): string {
  return `${LOCAL_AUDIO_PREFIX}${videoId}`;
}

export function localProxyUrl(videoId: string): string {
  return `${LOCAL_PROXY_PREFIX}${videoId}`;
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

/**
 * Client ladders yt-dlp tries in order. The 2026.11 release already picks
 * visionOS first, but a fixed list keeps older builds and a refused client
 * from ending the download. `youtubepot-bgutilhttp` supplies GVS tokens.
 */
const CLIENT_LADDERS: Array<{ name: string; extractorArgs: string[] }> = [
  { name: "default", extractorArgs: [] },
  { name: "visionos", extractorArgs: ["youtube:player_client=visionos,android_vr,tv,web_embedded"] },
  { name: "web_safari", extractorArgs: ["youtube:player_client=web_safari,visionos,android_vr,ios"] },
  { name: "android_vr", extractorArgs: ["youtube:player_client=android_vr,tv,web_safari"] },
];

export function ytDlpArgs(
  videoId: string,
  outPath: string,
  extraExtractorArgs: string[] = [],
): string[] {
  const args = [
    "-f",
    "140/bestaudio[ext=m4a]/bestaudio",
    "--no-playlist",
    "--no-warnings",
    "--no-progress",
    "--no-part",
    "--force-overwrites",
    "-o",
    outPath,
  ];
  for (const extra of [...extraExtractorArgs, `youtubepot-bgutilhttp:base_url=${POT_BASE_URL}`]) {
    args.push("--extractor-args", extra);
  }
  args.push(`https://music.youtube.com/watch?v=${videoId}`);
  return args;
}

function runYtDlp(
  videoId: string,
  outPath: string,
  timeoutMs: number,
  extraExtractorArgs: string[] = [],
  ladder = "default",
): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn("yt-dlp", ytDlpArgs(videoId, outPath, extraExtractorArgs), {
      stdio: ["ignore", "ignore", "pipe"],
    });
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
        logger.warn("media.ytdlp exit", { videoId, ladder, code, stderr: stderr.slice(-500) });
      }
      resolve(code === 0);
    });
  });
}

export interface YtDlpAudioProxy {
  /** Resolves when the first audio bytes arrive, or null if yt-dlp failed. */
  first: Promise<{ chunk: Buffer; mimeType: string } | null>;
  stdout: NodeJS.ReadableStream;
  close: () => void;
}

function sniffAudioMime(chunk: Buffer): string {
  if (chunk.length >= 4) {
    if (chunk[0] === 0x1a && chunk[1] === 0x45 && chunk[2] === 0xdf && chunk[3] === 0xa3) {
      return "audio/webm";
    }
    if (chunk.subarray(4, 8).toString("latin1") === "ftyp") return "audio/mp4";
  }
  return "audio/mp4";
}

/**
 * Musike-style local proxy: runs yt-dlp with `-o -` and pipes its stdout to the
 * relay without writing audio to disk. Used when the cache cannot be written.
 * It starts at byte 0 and does not support seeking.
 */
export function spawnYtDlpAudioProxy(videoId: string): YtDlpAudioProxy {
  const child = spawn("yt-dlp", ytDlpArgs(videoId, "-"), {
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => {
    stderr = (stderr + chunk.toString()).slice(-2000);
  });
  const first = new Promise<{ chunk: Buffer; mimeType: string } | null>((resolve) => {
    let settled = false;
    const finish = (value: { chunk: Buffer; mimeType: string } | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish(null);
    }, 25_000);
    child.stdout.once("data", (chunk: Buffer) => {
      child.stdout.pause();
      finish({ chunk, mimeType: sniffAudioMime(chunk) });
    });
    child.on("error", (error) => {
      logger.warn("media.ytdlp proxy spawn failed", { videoId, error: error.message });
      finish(null);
    });
    child.once("close", (code) => {
      if (code !== 0) {
        logger.warn("media.ytdlp proxy exit", { videoId, code, stderr: stderr.slice(-500) });
      }
      finish(null);
    });
  });
  return {
    first,
    stdout: child.stdout,
    close: () => {
      if (child.exitCode === null) child.kill("SIGKILL");
    },
  };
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
      // Do not end the name in `.part`: yt-dlp treats that as its own partial
      // file suffix and strips it, so the finished file lands without it.
      const temp = path.join(CACHE_DIR, `${videoId}.${process.pid}.${Date.now()}.tmp`);
      const deadline = Date.now() + timeoutMs;
      let ok = false;
      for (const ladder of CLIENT_LADDERS) {
        const remaining = deadline - Date.now();
        if (remaining < 5_000) break;
        ok = await runYtDlp(videoId, temp, remaining, ladder.extractorArgs, ladder.name);
        if (ok) break;
      }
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
