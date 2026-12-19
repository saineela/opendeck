import { afterEach, describe, expect, it, vi } from "vitest";
import { pickAudioPlaylist } from "./hlsFallback.js";
import { isPipedHost, resolveViaPiped } from "./pipedFallback.js";
import { ytDlpArgs } from "./ytdlpFallback.js";

describe("pickAudioPlaylist", () => {
  const manifest = [
    "#EXTM3U",
    '#EXT-X-MEDIA:URI="https://manifest.googlevideo.com/audio/itag/233/playlist/index.m3u8",TYPE=AUDIO,GROUP-ID="233"',
    '#EXT-X-MEDIA:URI="https://manifest.googlevideo.com/audio/itag/140/playlist/index.m3u8",TYPE=AUDIO,GROUP-ID="234"',
    '#EXT-X-MEDIA:URI="https://manifest.googlevideo.com/subtitles/en.m3u8",TYPE=SUBTITLES,GROUP-ID="subs"',
  ].join("\n");

  it("prefers the 128 kbps AAC rendition (itag 140)", () => {
    expect(pickAudioPlaylist(manifest)).toBe(
      "https://manifest.googlevideo.com/audio/itag/140/playlist/index.m3u8",
    );
  });

  it("falls back to the first audio rendition", () => {
    const without140 = manifest.replace("/itag/140/", "/itag/139/");
    expect(pickAudioPlaylist(without140)).toBe(
      "https://manifest.googlevideo.com/audio/itag/233/playlist/index.m3u8",
    );
  });

  it("returns null when the manifest has no audio rendition", () => {
    expect(pickAudioPlaylist("#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\nvideo.m3u8")).toBeNull();
  });
});

describe("piped fallback", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    delete process.env.PIPED_INSTANCES;
  });

  it("allows configured instances and their proxy subdomains", () => {
    process.env.PIPED_INSTANCES = "https://pipedapi.kavin.rocks";
    expect(isPipedHost("pipedapi.kavin.rocks")).toBe(true);
    expect(isPipedHost("pipedproxy-bom.kavin.rocks")).toBe(true);
    expect(isPipedHost("evil.example.com")).toBe(false);
  });

  it("returns the best audio stream from a healthy instance", async () => {
    process.env.PIPED_INSTANCES = "https://pipedapi.example.org";
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            audioStreams: [
              { url: "https://proxy.example.org/audio-low", mimeType: "audio/mp4", bitrate: 64_000 },
              { url: "https://proxy.example.org/audio-high", mimeType: "audio/mp4", bitrate: 160_000 },
            ],
          }),
          { status: 200 },
        ),
      ),
    );

    const result = await resolveViaPiped("bG_NI-cCxDs");
    expect(result).toEqual({ url: "https://proxy.example.org/audio-high", mimeType: "audio/mp4" });
  });

  it("ignores streams on hosts the relay would refuse", async () => {
    process.env.PIPED_INSTANCES = "https://pipedapi.example.org";
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            audioStreams: [{ url: "https://evil.invalid/audio", mimeType: "audio/mp4", bitrate: 160_000 }],
          }),
          { status: 200 },
        ),
      ),
    );

    expect(await resolveViaPiped("bG_NI-cCxDs")).toBeNull();
  });
});

describe("ytDlpArgs", () => {
  it("passes a client ladder and the PO token provider", () => {
    const args = ytDlpArgs("bG_NI-cCxDs", "/tmp/out.m4a", ["youtube:player_client=visionos"]);
    expect(args).toContain("youtube:player_client=visionos");
    expect(args.some((arg) => arg.startsWith("youtubepot-bgutilhttp:base_url="))).toBe(true);
    expect(args.at(-1)).toBe("https://music.youtube.com/watch?v=bG_NI-cCxDs");
  });
});
