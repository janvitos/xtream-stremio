# Xtream VOD for Stremio

A small self-hosted [Stremio](https://www.stremio.com/) addon that adds the movies and series of your
Xtream Codes account as **stream sources on Stremio's own title pages**. You keep browsing with
Stremio's catalogs and recommendations; when you open a title your provider carries, its copies show
up in the stream list next to your other sources.

One file, no dependencies, with a small settings page.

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

## Requirements

- Node.js 20.11 or newer (tested with Node 26). No `npm install` needed.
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
| Refresh interval | Never, monthly, weekly, daily (default) or hourly. Scheduled refreshes run at 03:00 server time; hourly runs every hour. A failed refresh is retried hourly. |

The page also has **Test connection** (account status, expiry, allowed streams, TMDB key),
**Refresh now**, and the current library status.

Settings, state and the index are stored in `data/` next to `addon.mjs` (file mode 0600).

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
  They are sent to your Stremio apps when you open a title.
- The addon only talks to your provider and to TMDB. It logs one line per Stremio request (path,
  status, stream count, client address) and never logs your login.

## Limitations

- Copies without a TMDB or IMDb ID from the provider can't be matched and are skipped.
- Streams are plain HTTP video files, so they play in the Stremio apps (desktop, Android, TV) but
  not in Stremio's browser version.
- Your provider's connection limit applies: with a one-stream account, a second device can't play
  at the same time.
- Picture problems (wrong aspect ratio, poor encodes) come from the provider's files; the addon
  passes their links through unchanged.

## Disclaimer

This addon provides no content. It only connects Stremio to an Xtream account you already have.
It is not affiliated with Stremio.

## License

GPL-2.0. See [LICENSE](LICENSE).
