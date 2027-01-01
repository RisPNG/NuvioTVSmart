# Run Nuvio TV Smart in a browser

## Set up the app

[Clone this fork and install the dependencies](../README.md#build-from-source). Use the Node.js version in [mise.toml](../mise.toml) and its copy of npm.

In the project folder, copy [local.example.properties](../local.example.properties) to `local.properties`. For account sync and movie and episode lookups, set `NUVIO_SUPABASE_URL`, `NUVIO_SUPABASE_ANON_KEY` and `TMDB_API_KEY`. Only put public client configuration in this file. Enter your account credentials in the app.

## Start the server

```sh
npm run serve
```

Open [Nuvio TV](http://127.0.0.1:12360/). Sign in with your email address or choose QR login from the account menu. Use the arrow keys, Enter and Escape to move around. Let the first sync finish before you search for plugin sources.

## Update or configure the server

The server builds the app if the bundle is missing. Run `npm run build` after frontend changes. Restart the server after changing its configuration or code. Set `HOST` and `PORT` to change the default loopback listener. An HTTPS reverse proxy should preserve the request host and allow streaming responses and byte ranges. A health check can use `GET /`.

## Playback and conversion

The browser plays supported files, HLS, and DASH using its media codecs. Signed-in sessions can fetch plugin resources and relay public HLS streams or files that require provider headers. The relay accepts public HTTP and HTTPS destinations on their standard ports. Playback links expire after 15 minutes of inactivity.

Install FFmpeg with HLS, libx264, and AAC support and place both `ffmpeg` and `ffprobe` on the server's PATH, or set `FFMPEG_PATH` and `FFPROBE_PATH`. The server inspects files on playback, keeps compatible tracks, and packages incompatible containers as HLS. It converts unsupported audio to stereo AAC and unsupported video to H.264 at up to 1080p. Alternate audio and embedded text subtitles appear in the player. Seeking beyond the available segments restarts conversion at that position. Without the tools, the browser can still play files it supports directly.

## Peer-to-peer playback

To use torrents, sign in and turn on P2P in Settings → Playback or accept the prompt when selecting a torrent. The server joins the swarm, so peers can see the server's IP address. File uploads are disabled. Use only content you have the right to access. WebTorrent uses DHT and public UDP trackers. Availability and startup time depend on peers. Set `TORRENT_ENABLED=false` to disable the service.

## Storage and limits

Torrent and conversion files use separate directories in the system temporary folder. The defaults allow two active torrents, 4 GiB per selected file, and 8 GiB of torrent cache. Set `TORRENT_MAX_ACTIVE`, `TORRENT_MAX_FILE_BYTES`, `TORRENT_CACHE_BYTES`, or `TORRENT_METADATA_TIMEOUT_MS` (default 30000) to tune these limits. FFmpeg defaults to one concurrent conversion, a 4 GiB source limit and a 4 GiB output budget. Configure these with `TRANSCODE_MAX_CONCURRENT`, `TRANSCODE_MAX_SOURCE_BYTES`, and `TRANSCODE_MAX_DISK_BYTES`. Restart the server after changing these values.
