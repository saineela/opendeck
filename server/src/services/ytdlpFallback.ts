import { spawn } from "node:child_process";
import { mkdir, rename, rm, stat } from "node:fs/promises";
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
 */

const CACHE_DIR = path.join(process.env.DATA_DIR?.trim() || "/data", "audio-cache");
const POT_BASE_URL = process.env.POT_PROVIDER_URL?.trim() || "http://127.0.0.1:4416";
export const LOCAL_AUDIO_PREFIX = "odk-local://audio/";

const inFlight = new Map<string, Promise<string | null>>();

export function localAudioUrl(videoId: string): string {
  return `${LOCAL_AUDIO_PREFIX}${videoId}`;
}

export function cachedAudioPath(videoId: string): string {
  return path.join(CACHE_DIR, `${videoId}.m4a`);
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
