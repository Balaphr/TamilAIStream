# tamilai-autosync — TamilAI Stream Builder integration

Scheduled import of **new** Tamil song releases into the TamilAI Stream
Builder library every 6 hours, using the Builder's existing **Own Storage**.
No Cloudflare R2 and no new storage provider are introduced by this service.
Demo mode (synthetic, copyright-safe audio) is the default. A licensed feed
requires `RIGHTS_CONFIRMED=true`. Never scrape masstamilan.dev.

## Modes

| Mode | When to use | What it does |
|---|---|---|
| `STORAGE_MODE=folder` (default for local/same-host) | Autosync runs on the same filesystem/host as the Builder data folder | Writes `audio/<sha256>.wav`, `covers/<sha256>.png`, `library/library.json` under `STORAGE_FOLDER`. Relative folders resolve under `tamilai-autosync/` regardless of cwd; absolute paths are preserved. |
| `STORAGE_MODE=api` (separate host / Cloudflare Worker) | Autosync is a Node service separate from the Builder Worker | Uploads through the Builder's real Own Storage proxy and merges songs into the Builder draft via its real admin routes. |

## Real Builder routes used (API mode)

From `src/index.js` in the Builder project (`tamilai.stream` Worker):

- Media upload: `POST /api/admin/own-storage/upload`
  (multipart `file` + `category` = `song`/`thumbnail`; returns `{ url, objectId }`).
  Configured as `MEDIA_API_URL=https://tamilai.stream/api/admin/own-storage`.
- Draft read/write: `GET|PUT /api/admin/draft`
  (`BUILDER_API_URL=https://tamilai.stream/api/admin`, admin bearer token).
- Publish: `POST /api/admin/publish` — **whole-draft publish** in the Builder.
  Autosync never calls a blanket publish for other people's drafts; in folder
  mode, `publishSong()` changes only the exact autosync-owned entry.

## Song schema mapping

Autosync entries carry: title, artist, movie, musicDirector (`director`),
singer, language, genre (`category`), year, era (`decade`), duration,
audio (`streamUrl`), thumbnail (`coverUrl`), lyrics, visibility (`enabled`),
homepage section (`sectionId`, default `new-releases`), feature order
(`featuredRank`), `sourceId`, `fingerprint`, `status`, `createdAt`,
`publishedAt`.

## Run it

```bash
npm run setup        # generates tamilai-autosync/.env (strong ADMIN_TOKEN) + folders
npm run sync         # one-shot demo sync: 6 drafts imported, 2 old skipped; 2nd run: 0 new
npm test             # smoke test (auth 401, traversal block, dedupe, single-song publish)
npm run automation   # service + scheduler on port 8787 (sync every 6 h)
```

Dev exposure through the Builder Vite server (port 3000):

```text
/backend/autosync/*  ->  http://localhost:8787/*   (vite.config.js proxy)
```

Production: run behind HTTPS (reverse proxy) — bearer tokens must travel
over TLS. Keep `.env` out of git (already gitignored).

## Enable a licensed feed later

1. Obtain rights/written permission for the recordings.
2. Host/provide a JSON feed in the format documented in `src/sources/feed.js`.
3. Set in `tamilai-autosync/.env`:

   ```dotenv
   SOURCE_MODE=feed
   FEED_URL=https://your-provider.example/feed
   FEED_KEY=...
   RIGHTS_CONFIRMED=true
   ```

The feed source refuses to run without `RIGHTS_CONFIRMED=true`.

## Publishing rules (enforced)

- Only songs created by this service (`source: "autosync"`) can be published
  or unpublished; the code refuses anything else.
- First run imports the last 30 days; later runs are incremental
  (`releasedAt > lastRunAt`) with `sourceId` + fingerprint dedupe.
- `AUTO_PUBLISH=false` by default: imports stay drafts until you publish.
