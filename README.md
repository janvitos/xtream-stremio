# Xtream VOD for Stremio

A small self-hosted [Stremio](https://www.stremio.com/) addon that adds the movies and series of your
Xtream Codes account as **stream sources on Stremio's own title pages**. You keep browsing with
Stremio's catalogs and recommendations; when you open a title your provider carries, its copies show
up in the stream list next to your other sources. Each copy shows its language tag and, when the
provider gives it, its resolution and HDR (for example `4K · Dolby Vision` or `1080p`).

One file, no dependencies, with a small settings page. Optional: with ffmpeg installed, a quality
limit per device (Up to 1080p / Up to 720p) so copies a device can't play (4K, HEVC, HDR,
Dolby Vision, DTS) are converted on the fly.

## How it works

- Downloads your provider's movie and series lists through the Xtream API
  (`get_vod_streams`, `get_series`), not the full M3U playlist, which can be hundreds of MB.
- Indexes every copy by the TMDB ID the provider attaches to it (or the IMDb ID, when the provider
  puts one there instead).
- When you open a title, Stremio sends its IMDb ID. The addon makes one TMDB lookup (cached) to get
  the TMDB ID and returns the matching copies. Episodes come from `get_series_info` (cached).
- Streams only: no catalogs and no live TV.
- The index is saved to disk, so restarts are instant. A refresh that fails, or that gets an empty
  list back from the provider, keeps the previous library.

### Quality limits (optional, needs ffmpeg)

Each device gets one of: **Original** (the provider's link, untouched, as without ffmpeg),
**Up to 1080p** or **Up to 720p**. There is a choice for all devices and, optionally, one per device.

- With a limit, every copy plays through this server. When Stremio asks for streams, the addon
  checks each copy against the provider's details (`get_vod_info`, or the episode details):
  - **H.264, 8-bit, normal colour (SDR), within the limit, with AAC/AC-3/E-AC-3/MP3 audio**: sent
    untouched. The server reads ahead of the player into a small disk cache, which smooths out slow
    moments from the provider.
  - **Anything else** (larger than the limit, HEVC, HDR10, HLG, Dolby Vision, DTS audio, or no
    details from the provider): converted to H.264 + AAC and sent as HLS in 3-second pieces. HDR and
    Dolby Vision are tone-mapped to normal colour. Every audio track is kept, with its language, so
    the player picks by its own language setting. Seeking works; jumping past what's converted
    restarts the conversion there, which takes a few seconds.
- **Conversion method**: found at startup by a 1-second test conversion, not by inspecting
  hardware. The graphics chip through VAAPI (AMD and Intel on Linux) is tried first, then the
  processor (libx264). HDR tone mapping uses libplacebo (Vulkan), which handles Dolby Vision
  correctly, and falls back to ffmpeg's zscale/tonemap filters. The settings page shows what was
  found and the speed of the latest conversion.
- **Devices** are recognised by their address on your network: Stremio doesn't tell addons which
  device is asking, and installed addons are shared by every device on the same Stremio account. A
  device with no choice of its own (a new device, a phone away from home) uses the choice for all
  devices.

## Requirements

- Node.js 20.11 or newer (tested with Node 26). No `npm install` needed.
- Optional, for quality limits: `ffmpeg` and `ffprobe` (tested with ffmpeg 9.1). For conversion on
  the graphics chip: a VAAPI driver (Mesa for AMD, `intel-media-driver` for Intel) and, for HDR and
  Dolby Vision, a Vulkan driver. In Docker, pass the graphics device (`--device /dev/dri`). Without
  a graphics chip, the processor converts; 4K HDR copies may then be slower than real time.
- An Xtream Codes account and a free [TMDB API key](https://www.themoviedb.org/settings/api).
- An HTTPS address for the addon. Stremio only installs addons over HTTPS (except on `localhost`),
  so put it behind a reverse proxy such as Caddy.

## Run

```sh
PORT=7000 node addon.mjs
```

Open `https://<your-address>/configure`, fill in the settings, save, then click **Install in Stremio**.

### Settings

| Setting | |
|---|---|
| Provider address | `http://host:port`. You can also paste your full playlist link (`get.php?username=…&password=…`); the login is taken from it. |
| Username / password | Your Xtream login. The password is never shown again after saving. |
| TMDB API key | v3 API key or v4 read access token. |
| Languages and versions | Checkboxes built from the tags in your provider's titles (`EN - …`, `PL 4K - …`, `[SE] …`), with counts. Only checked tags appear in Stremio; with none checked, every copy appears. |
| Playback | Shown when ffmpeg works. The quality for all devices (Original, Up to 1080p, Up to 720p) and the device list: each device that opened a title, with its address, app and when it was last seen. Name a device and give it its own choice, or **Forget** it. |
| Refresh interval | Never, monthly, weekly, daily (default) or hourly. Scheduled refreshes run at 03:00 server time; hourly runs every hour. A failed refresh is retried hourly. |

The page also has **Test connection** (account status, expiry, allowed streams, TMDB key),
**Refresh now**, and the current library status.

Settings, state and the index are stored in `data/` next to `addon.mjs` (file mode 0600), or in
`DATA_DIR` if set. The stream being played through the server is cached in `data/cache/`: at most
about 2 GB of the original file plus 20 minutes of converted pieces, deleted when another title
starts, after 30 minutes idle, and at startup. `FFMPEG` and `FFPROBE` can point to other binaries.

### systemd

```ini
[Unit]
Description=Xtream VOD Stremio addon
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=youruser
WorkingDirectory=/path/to/xtream-stremio
Environment=PORT=7000
UMask=0077
ExecStart=/usr/bin/node addon.mjs
Restart=on-failure
RestartSec=5

[Install]
WantedBy=multi-user.target
```

## Security

- The settings page has **no login**. Keep the addon reachable only from your own network or VPN,
  for example with an IP-restricted reverse-proxy route. Anyone who can reach it can change the
  settings and get stream links.
- `data/settings.json` holds your Xtream login and TMDB key in plain text (mode 0600).
- Xtream stream links contain your username and password; that's how the Xtream format works.
  They are sent to your Stremio apps when you open a title with the Original choice. With a quality
  limit, devices get links to this server instead, signed with a secret kept in `settings.json`, so
  nobody else can make the server play or convert anything; they contain no login.
- The addon only talks to your provider and to TMDB. It logs one line per Stremio request (path,
  status, stream count, client address) and never logs your login.

## Limitations

- Copies without a TMDB or IMDb ID from the provider can't be matched and are skipped.
- Streams are plain HTTP video files, so they play in the Stremio apps (desktop, Android, TV) but
  not in Stremio's browser version.
- Your provider's connection limit applies: with a one-stream account, a second device can't play
  at the same time. Through the server, one stream plays at a time: a new play from the same device
  replaces the current one; another device gets "one stream at a time" until the first has been
  quiet for 15 seconds.
- Converted streams carry no embedded subtitles (Stremio's subtitle addons still work). HEVC copies
  are converted on limited devices even at 1080p, because many older devices can't play HEVC.
- Device recognition needs each device to keep its address. Devices reaching the addon over IPv6
  with privacy addresses, or through your router's public address from inside your home (NAT
  loopback), can't be told apart; point the addon's name to its local address instead.
- Picture problems (wrong aspect ratio, poor encodes) come from the provider's files; the addon
  passes them through unchanged (or converts them as they are).

## Disclaimer

This addon provides no content. It only connects Stremio to an Xtream account you already have.
It is not affiliated with Stremio.

## License

GPL-2.0. See [LICENSE](LICENSE).
