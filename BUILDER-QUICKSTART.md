# Builder quick start

Open `/builder` (or `/builder.html`) and sign in with the existing administrator credentials.

## Music and Cloudflare R2

- Use **Music library → Add song** for the detailed song form (artist, movie, singer, director, language, genre, year, era, and duration). Use **Add station or song** for radio streams and general library edits.
- Upload audio and artwork from either form; files go to the existing Cloudflare R2 bucket and use same-origin `/api/media/...` URLs. New songs must use R2-hosted audio; an uploaded thumbnail is optional.
- Use **Sync existing Cloudflare R2 uploads** to add previously uploaded audio and matching artwork to the draft without re-uploading files.
- Deleting a library item moves it to **Trash** and removes it from the live manifest immediately. Its R2 files remain until you restore it or permanently delete it from Trash.
- Restore is available while all linked R2 files still exist. **Delete permanently** and **Delete all permanently** remove only files that are not shared by live items or other Trash entries.
- If an audio object is deleted directly from R2, the scheduled reconciliation moves its song to Trash and removes it from the live site; missing thumbnails are cleared. Reconciliation also runs when the Builder opens. The scheduled check runs every 10 minutes.
- **Save draft** stores the builder draft in R2. **Publish changes** updates `content-manifest.json` and creates a pre-publish version snapshot; Trash deletions and restores are applied live immediately.
- Existing songs, stations, and other manifest data are retained when the builder publishes.

## Website design

The Design controls are saved to the published manifest's `siteSettings`. The public-site adapter reads those settings and the published music collections from the manifest.

## Cloudflare requirements

The Worker needs its `MEDIA_BUCKET` R2 binding and the existing admin HMAC secret. The attached builder's Team, API, payments/account-management, and password-management panels depend on the separate attached Node backend; those endpoints are not implemented by this Worker and return an explicit unavailable response. Analytics and the Help inbox use the existing Worker/R2 services.
