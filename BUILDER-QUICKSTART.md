# Builder quick start

Open `/builder` (or `/builder.html`) and sign in with the existing administrator credentials.

## Music and storage providers

- Use **Music library → Add song** for the detailed song form (artist, movie, singer, director, language, genre, year, era, and duration). Use **Add station or song** for radio streams and general library edits.
- Choose **Cloudflare R2** or **Own Storage** in the item form before uploading audio or a thumbnail. New songs must use media from the selected provider; an uploaded thumbnail is optional. R2 remains the default provider for general website image uploads unless changed in Settings.
- Open **Settings → Storage** to select the default image-upload provider and connect Own Storage. Enter the API key yourself and select **Save and Test Connection**; the Builder verifies it with `POST /api/verify`, clears the input, and stores only an AES-GCM-encrypted value in private R2. The encryption key is derived from the Worker `ADMIN_HMAC_SECRET` when it is set, and falls back to the built-in development secret otherwise, so Own Storage works out of the box. Configure `ADMIN_HMAC_SECRET` for production before saving a key; if you change it later, reconnect Own Storage once because the stored value can no longer be decrypted. The key is never returned by status or upload responses.
- Own Storage uploads are proxied by the authenticated Worker using the documented multipart `file` field and `x-api-key` header. Public media URLs use the API's `/api/media/{object_id}` route and are checked with a ranged GET before an upload is reported successful. There is no automatic fallback to R2. Each upload carries a semantic category (`song`, `fm`, or `thumbnail`); if the API rejects that value with HTTP 400, 404, or 422, the Worker retries against the legacy `audio` / `images` category before reporting failure. The Builder shows a progress bar while the file transfers.
- Switching the default provider does not migrate or rewrite existing media URLs. The Builder records provider and Own Storage object IDs for library items so delete, restore, and permanent-delete actions target the same storage provider.
- Use **Sync existing Cloudflare R2 uploads** to add previously uploaded audio and matching artwork to the draft without re-uploading files.
- Use **Own Storage Sync** (Library, next to the R2 sync button) to scan the connected Own Storage service and import its songs into the separate **Own Storage** section of the Library. Original song names, folder/movie names, categories, cover art, and metadata are kept, and a repeated sync never duplicates a song that is already in the draft. Syncing only writes the draft, never the published manifest, and it never reads or writes R2 keys, folders, or listings — each provider keeps its own sync, management, and delete flow. Because the API documents no active-file listing, the scan uses a listing route when the service exposes one and otherwise covers every Own Storage file recorded by this Builder; each not-yet-synced file is confirmed with a ranged GET first.
- Uploading a song records the filename the admin chose in this Builder's media ledger, returns it from the upload API, and forwards it to the storage service, so the real song name is what the API reports. The Library and Own Storage Sync never display an object ID, timestamp or random number as a song title: when a service only answers with its generated object name, the original filename recorded by this Builder is used instead. Running **Own Storage Sync** also repairs songs whose title had already become an object ID - only the displayed name in the draft and the Builder's own ledger is rewritten, never a stored file, and Cloudflare R2 is not written.
- Deleting a library item moves it to **Trash** and removes it from the live manifest immediately. R2 files remain in R2; Own Storage files are moved through the API's `/api/files/{object_id}` endpoint into provider Trash.
- Restore and permanent deletion use the matching provider's documented endpoints. Shared files are retained. **Delete all permanently** in Builder Trash only purges unshared files linked to those Builder items. Own Storage Trash also has its own explicit **Delete all permanently** action, which empties that provider's Trash after confirmation.
- If an audio object is deleted directly from R2, the scheduled reconciliation moves its song to Trash and removes it from the live site; missing thumbnails are cleared. Reconciliation also runs when the Builder opens. The scheduled check runs every 10 minutes.
- **Save draft** stores the builder draft in R2. **Publish changes** updates `content-manifest.json` and creates a pre-publish version snapshot; Trash deletions and restores are applied live immediately.
- Existing songs, stations, and other manifest data are retained when the builder publishes.

## Own Storage API limitations

- The public API specification documents health, key verification, multipart upload, public media, Trash listing, restore, and permanent deletion. It does not document storage-usage totals, a complete active-file listing, upload/Trash response schemas, allowed upload categories, or webhooks for out-of-band deletion.
- The Builder therefore reports storage usage as unavailable and can manage Own Storage media attached to Builder items plus files returned by its Trash endpoint. When an Own Storage file is moved to provider Trash outside the Builder, known Builder references are reconciled on Builder load or Trash refresh; there is no webhook for immediate updates, and permanent deletion made directly in the service cannot be detected without an active-file listing. R2 reconciliation remains unchanged.
- Upload and Trash response fields are validated against the response shapes the Worker recognizes. If the service returns a different undocumented shape, the Builder shows an error rather than falling back to R2. Unknown upload categories are retried against the legacy `audio` / `images` value first.

## Troubleshooting connection errors

- **HTTP 401 / 403** — the API key was rejected. Save and test a different key.
- **HTTP 530 (Cloudflare error 1033), 521–526, or any other 5xx** — the Own Storage origin server is offline or its Cloudflare Tunnel is not running. This is a service outage, not an API key problem: the key is not stored, and the message says so explicitly. Check the `cloudflared` tunnel / origin host for `tamil-storage.tamilai.stream` before re-entering a key. `GET /api/admin/own-storage/health` reports the same cause without needing a key.
- **HTTP 429** — rate limited; wait and retry.

## Storage dashboard

**Settings → Storage dashboard** shows live status reported by the Worker:

- Active storage provider, API connection state (including whether the key came from the stored credential or the Worker environment), storage health, and the configured Own Storage base URL.
- Last successful connection, meaning when the stored API key last verified.
- Total uploaded files, songs, FM audio, thumbnails, and provider Trash counts. These totals come from the Builder's own upload ledger in R2 (`builder-media-records.json`), because the API documents no active-file listing.
- Used and available space are always shown as **Unavailable** — the Own Storage API exposes no capacity endpoint.

The panel is powered by two admin endpoints: `GET /api/admin/own-storage/health` and `GET /api/admin/own-storage/dashboard`. Both require an admin session.

## Worker configuration

| Variable | Required | Purpose |
| --- | --- | --- |
| `MEDIA_BUCKET` | yes | R2 binding for content, drafts, Trash, and the media ledger. |
| `ADMIN_HMAC_SECRET` | recommended | Signs admin sessions and encrypts the stored Own Storage key; falls back to a built-in development value. |
| `OWN_STORAGE_BASE_URL` | no | Overrides the Own Storage API base URL (default `https://tamil-storage.tamilai.stream`). |
| `OWN_STORAGE_API_KEY` | no | Supplies an API key when none has been saved from the Builder. |
| `OWN_STORAGE_CATEGORY_SONGS` / `_FM` / `_THUMBNAILS` | no | Override the upload category candidates tried for each kind. |

A key saved through the Builder is stored encrypted and always takes precedence over `OWN_STORAGE_API_KEY`. No database or migration is required: all Builder state, including the upload ledger, lives in R2 JSON objects.

## Website design

The Design controls are saved to the published manifest's `siteSettings`. The public-site adapter reads those settings and the published music collections from the manifest.

## Cloudflare requirements

The Worker needs its `MEDIA_BUCKET` R2 binding. `ADMIN_HMAC_SECRET` is optional but recommended in production (for example, configure it with `wrangler secret put ADMIN_HMAC_SECRET`); without it the Worker signs admin sessions and encrypts the Own Storage key with a built-in development fallback. Setting or changing the secret after a key is already saved requires reconnecting Own Storage. The attached builder's Team, payments/account-management, and password-management panels depend on the separate attached Node backend; those endpoints are not implemented by this Worker and return an explicit unavailable response. Analytics and the Help inbox use the existing Worker/R2 services.
