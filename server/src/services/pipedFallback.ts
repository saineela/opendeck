import { logger } from "../logger.js";

/**
 * Piped mirror fallback.
 *
 * Piped is a free, keyless YouTube frontend API. `/streams/:videoId` returns
 * audio streams proxied by the instance, which gives a second mirror next to
 * Invidious when googlevideo caps a direct URL at this server. Public instances
 * come and go, so each one is time-boxed and the caller continues when none
 * answers. Configure extra ones with `PIPED_INSTANCES` (comma-separated).
 */

const DEFAULT_INSTANCES = [
  "https://pipedapi.ducks.party",
  "https://api.piped.private.coffee",
  "https://pipedapi.kavin.rocks",
  "https://pipedapi.leptons.xyz",
];
const REQUEST_TIMEOUT_MS = 3_000;

export function pipedInstances(): string[] {
  const raw = process.env.PIPED_INSTANCES?.trim();
  const list = raw ? raw.split(",") : DEFAULT_INSTANCES;
  return list
    .map((value) => value.trim().replace(/\/+$/, ""))
    .filter(Boolean)
    .filter((value, index, all) => all.indexOf(value) === index);
}

function registrableDomain(hostname: string): string {
  const parts = hostname.toLowerCase().split(".");
  return parts.slice(-2).join(".");
}

/**
 * True when `hostname` belongs to a configured Piped instance or one of its
 * sibling subdomains (Piped serves media from a separate `pipedproxy-*` host
 * under the same domain). Used by the relay allowlist.
 */
export function isPipedHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return pipedInstances().some((base) => {
    try {
      const instanceHost = new URL(base).hostname.toLowerCase();
      if (host === instanceHost) return true;
      return host.endsWith(`.${registrableDomain(instanceHost)}`);
    } catch {
      return false;
    }
  });
}

export type PipedPlayback = { url: string; mimeType: string };

export async function resolveViaPiped(videoId: string): Promise<PipedPlayback | null> {
  for (const base of pipedInstances()) {
    try {
      const response = await fetch(`${base}/streams/${videoId}`, {
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (!response.ok) {
        logger.warn("youtube.piped rejected", { base, status: response.status });
        continue;
      }
      const payload = (await response.json()) as {
        audioStreams?: Array<{ url?: string; mimeType?: string; bitrate?: number }>;
        error?: string;
      };
      if (payload.error) {
        logger.warn("youtube.piped error", { base, error: payload.error.slice(0, 120) });
        continue;
      }
      const audio = (payload.audioStreams ?? [])
        .filter((stream) => typeof stream.url === "string" && stream.url.startsWith("https://"))
        .sort((a, b) => Number(b.bitrate ?? 0) - Number(a.bitrate ?? 0))[0];
      if (!audio?.url) {
        logger.warn("youtube.piped format missing", { base });
        continue;
      }
      // Only hand URLs back to the relay that it will accept.
      const host = new URL(audio.url).hostname;
      const googlevideo = host === "googlevideo.com" || host.endsWith(".googlevideo.com");
      if (!googlevideo && !isPipedHost(host)) {
        logger.warn("youtube.piped host not allowed", { base, host });
        continue;
      }
      logger.info("youtube.piped resolved", { base, videoId });
      return {
        url: audio.url,
        mimeType: String(audio.mimeType ?? "audio/mp4").split(";")[0],
      };
    } catch (error) {
      logger.warn("youtube.piped failed", {
        base,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return null;
}
