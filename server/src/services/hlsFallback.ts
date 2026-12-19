import { spawn } from "node:child_process";
import { mkdir, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { logger } from "../logger.js";
import {
  audioCacheDir,
  audioCacheMaxBytes,
  cachedAudioPath,
  pruneAudioCache,
} from "./ytdlpFallback.js";

/**
 * HLS audio fallback.
 *
 * The signed-out visionOS player response carries an HLS manifest next to its
 * direct formats. On some networks googlevideo caps the direct file URLs at
 * about one megabyte, but the HLS segments on the same CDN are served in full.
 * The audio rendition is a set of MPEG-TS segments (AAC); this module fetches
 * them, joins them, remuxes to a single fMP4 `.m4a` with ffmpeg, and stores it
 * in the audio cache so the existing cached-audio relay can serve it with
 * Range support.
 *
 * Best-effort: any failure returns null and the caller tries the next method.
 */

const REQUEST_TIMEOUT_MS = 15_000;
const SEGMENT_TIMEOUT_MS = 20_000;
const DOWNLOAD_CONCURRENCY = 4;
const FFMPEG_TIMEOUT_MS = 60_000;

function isGooglevideoUrl(raw: string): URL | null {
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:") return null;
    const host = url.hostname.toLowerCase();
    if (host !== "googlevideo.com" && !host.endsWith(".googlevideo.com")) return null;
    return url;
  } catch {
    return null;
  }
}

/**
 * Picks the audio media playlist URI from an HLS master manifest.
 * Prefers the 128 kbps AAC rendition (itag 140); otherwise the first audio one.
 */
export function pickAudioPlaylist(manifest: string): string | null {
  let fallback: string | null = null;
  for (const line of manifest.split(/\r?\n/)) {
    if (!line.startsWith("#EXT-X-MEDIA:")) continue;
    if (!line.includes("TYPE=AUDIO")) continue;
    const uri = /URI="([^"]+)"/.exec(line)?.[1];
    if (!uri) continue;
    if (/(?:itag\/|itag%3D)140(?:\/|[^0-9]|$)/.test(uri)) return uri;
    if (!fallback) fallback = uri;
  }
  return fallback;
}

function parseMediaPlaylist(playlist: string): { init: string | null; segments: string[] } {
  let init: string | null = null;
  const segments: string[] = [];
  for (const line of playlist.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith("#EXT-X-MAP:")) {
      init = /URI="([^"]+)"/.exec(trimmed)?.[1] ?? init;
    } else if (!trimmed.startsWith("#")) {
      segments.push(trimmed);
    }
  }
  return { init, segments };
}

async function fetchText(url: string, timeoutMs: number): Promise<string> {
  const response = await fetch(url, {
    signal: AbortSignal.timeout(timeoutMs),
    headers: { "user-agent": "Mozilla/5.0" },
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.text();
}

async function fetchBytes(url: string, timeoutMs: number): Promise<Buffer> {
  const response = await fetch(url, {
    signal: AbortSignal.timeout(timeoutMs),
    headers: { "user-agent": "Mozilla/5.0" },
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return Buffer.from(await response.arrayBuffer());
}

function runFfmpeg(inputPath: string, outputPath: string, bsFilter: boolean): Promise<boolean> {
  return new Promise((resolve) => {
    const args = [
      "-y",
      "-loglevel",
      "error",
      "-i",
      inputPath,
      "-vn",
      "-c:a",
      "copy",
      ...(bsFilter ? ["-bsf:a", "aac_adtstoasc"] : []),
      "-movflags",
      "+faststart",
      outputPath,
    ];
    const ffmpeg = process.env.FFMPEG_PATH?.trim() || "ffmpeg";
    const child = spawn(ffmpeg, args, { stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString()).slice(-1000);
    });
    const timer = setTimeout(() => child.kill("SIGKILL"), FFMPEG_TIMEOUT_MS);
    child.on("error", (error) => {
      clearTimeout(timer);
      logger.warn("media.hls ffmpeg spawn failed", { error: error.message });
      resolve(false);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        logger.warn("media.hls ffmpeg failed", { code, stderr: stderr.slice(-300) });
      }
      resolve(code === 0);
    });
  });
}

export async function downloadAudioViaHls(
  videoId: string,
  manifestUrl: string,
  timeoutMs = 120_000,
): Promise<string | null> {
  if (!/^[A-Za-z0-9_-]{11}$/.test(videoId)) return null;
  const manifest = isGooglevideoUrl(manifestUrl);
  if (!manifest) return null;

  const target = cachedAudioPath(videoId);
  try {
    const existing = await stat(target);
    if (existing.size > 0) return target;
  } catch {
    // not cached yet
  }

  const deadline = Date.now() + timeoutMs;
  let tsPath: string | null = null;
  let m4aPath: string | null = null;
  try {
    const master = await fetchText(manifest.toString(), REQUEST_TIMEOUT_MS);
    const audioUri = pickAudioPlaylist(master);
    if (!audioUri) {
      logger.warn("media.hls no audio playlist", { videoId });
      return null;
    }
    const mediaUrl = isGooglevideoUrl(new URL(audioUri, manifest).toString());
    if (!mediaUrl) return null;
    const media = await fetchText(mediaUrl.toString(), REQUEST_TIMEOUT_MS);
    const { init, segments } = parseMediaPlaylist(media);
    if (segments.length === 0) {
      logger.warn("media.hls empty playlist", { videoId });
      return null;
    }

    const resolvedInit = init
      ? isGooglevideoUrl(new URL(init, mediaUrl).toString())
      : null;
    const resolvedSegments: string[] = [];
    for (const segment of segments) {
      const url = isGooglevideoUrl(new URL(segment, mediaUrl).toString());
      if (!url) return null;
      resolvedSegments.push(url.toString());
    }

    const chunks: Array<Buffer | undefined> = new Array(resolvedSegments.length);
    let next = 0;
    const worker = async () => {
      for (;;) {
        const index = next;
        next += 1;
        if (index >= resolvedSegments.length) return;
        if (Date.now() > deadline) throw new Error("HLS deadline exceeded.");
        let lastError: unknown = null;
        for (let attempt = 0; attempt < 2; attempt += 1) {
          try {
            chunks[index] = await fetchBytes(resolvedSegments[index], SEGMENT_TIMEOUT_MS);
            lastError = null;
            break;
          } catch (error) {
            lastError = error;
          }
        }
        if (lastError) throw lastError;
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(DOWNLOAD_CONCURRENCY, resolvedSegments.length) }, worker),
    );

    const dir = audioCacheDir();
    await mkdir(dir, { recursive: true });
    const stamp = `${process.pid}.${Date.now()}`;
    tsPath = path.join(dir, `${videoId}.${stamp}.ts`);
    m4aPath = path.join(dir, `${videoId}.${stamp}.part.m4a`);

    const parts: Buffer[] = [];
    if (resolvedInit) {
      parts.push(await fetchBytes(resolvedInit.toString(), REQUEST_TIMEOUT_MS));
    }
    for (const chunk of chunks) if (chunk) parts.push(chunk);
    await writeFile(tsPath, Buffer.concat(parts));

    let ok = await runFfmpeg(tsPath, m4aPath, true);
    if (!ok) ok = await runFfmpeg(tsPath, m4aPath, false);
    if (!ok) return null;

    const size = (await stat(m4aPath)).size;
    if (size <= 0) return null;
    await rename(m4aPath, target);
    m4aPath = null;
    logger.info("media.hls cached", {
      videoId,
      segments: resolvedSegments.length,
      bytes: size,
    });
    try {
      await pruneAudioCache(audioCacheDir(), audioCacheMaxBytes(), target);
    } catch (error) {
      logger.warn("media.hls cache prune failed", {
        videoId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    return target;
  } catch (error) {
    logger.warn("media.hls failed", {
      videoId,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  } finally {
    if (tsPath) await rm(tsPath, { force: true }).catch(() => undefined);
    if (m4aPath) await rm(m4aPath, { force: true }).catch(() => undefined);
  }
}
