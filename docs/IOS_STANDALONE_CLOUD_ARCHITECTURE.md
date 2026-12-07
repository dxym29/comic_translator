# iPhone Standalone Cloud Architecture & Migration Plan

Status: architecture baseline only. This document does not change the existing desktop processing workflow.

## Product boundary

- Keep the Electron desktop application and its local SQLite/filesystem mode working.
- Add a separate installable iPhone PWA that talks to cloud services directly.
- Do not change the meaning, order, prompts, model fallback policy, OCR engine, inpainting engine, typesetting renderer, glossary/NameLock rules, or manual review workflow.
- Cloud mode is a deployment/storage adapter around the existing Python processing code, not a rewrite of the processing pipeline.

## Proposed free-tier-first deployment

1. **Frontend:** Cloudflare Pages, serving the standalone PWA (static HTML/CSS/JS, service worker, web manifest). The PWA must not require the user's PC or Tailscale.
2. **Identity and relational data:** Supabase Auth + Postgres. Use per-user ownership and Row Level Security. Keep project/chapter/page/stage-run/glossary/job metadata in Postgres. Never expose the Supabase service-role key to the browser.
3. **Image and archive storage:** Cloudflare R2, accessed only through authenticated backend-issued short-lived upload/download URLs or the Python API. Store original uploads, intermediate cleaned/rendered pages, and exports as object keys. Keep large binary files out of Postgres.
4. **Processing API:** Google Cloud Run running the existing FastAPI/Python engine in a container. Use request-based billing, min instances = 0, bounded max instances/concurrency, strict budget alerts, and no local persistent-data assumptions. Cloud Run's always-free allowance is usage-based, not an unlimited free server; a billing account is required and overages can be charged.
5. **Gemini:** continue using the current Gemini call chain and prompts. Store the Gemini API key as a server-side secret; never ship it in PWA JavaScript.

## Why this split

- Cloudflare Workers are suitable for lightweight edge/API glue but their Free CPU time is too small for the current PaddleOCR, PyTorch inpainting, and Qt typesetting work.
- Supabase Edge Functions have a 2-second CPU limit and a 150-second Free wall-clock limit, so they should not run the current image-processing pipeline.
- Render Free web services sleep after 15 minutes idle and lose local filesystem changes on restart/redeploy; they are not a safe place for the current local SQLite/project-file design.
- Cloud Run provides containerized Python execution and a monthly always-free request-based allowance, but all durable state must live outside its disposable container filesystem.

## Cloud/local compatibility contract

Introduce adapters behind existing interfaces:

- Database: local mode continues to use SQLite; cloud mode uses Postgres. Keep the existing logical records and stage checkpoint semantics.
- Files: local mode continues to use project directories; cloud mode maps project-relative paths to R2 object keys. The processing request downloads required inputs to a temporary workspace and uploads outputs before recording a completed checkpoint.
- Project ownership: cloud API requires an authenticated user and scopes every project, chapter, stage history, glossary, and object key to that user.
- API keys: local mode may keep its current local environment behavior; cloud mode reads secrets only on the server.
- Export: generate archives in temporary workspace, persist them to R2, then return a short-lived download URL. The iPhone uses browser download/share behavior; it never writes to a PC path.

The UI should use a stable logical file reference (project/page/object key) rather than assuming that a cloud file is a local absolute filesystem path. Preserve the existing local path contract in local mode until desktop regression tests pass.

## Processing and Auto Batch behavior

- Keep the same per-page stage order and same Python stage functions.
- Keep checkpoint writes after each completed stage/page.
- Auto Batch must be resumable from persisted stage checkpoints; a disconnected iPhone must not erase completed work.
- Avoid relying on an in-memory background task that may disappear when a Cloud Run instance scales to zero. The initial cloud adapter should process bounded page/stage requests and persist each checkpoint before returning.
- Large chapter jobs need an explicit resumable job record and client-side polling/continuation. Do not silently change the current workflow to a different queue model.

## Migration phases

### Phase 0 — isolated branch and baseline (this branch)
- Create `ios-standalone-cloud` from `main`.
- Document deployment boundaries, free-tier constraints, and compatibility contract.
- Do not deploy or modify `main`.

### Phase 1 — persistence and file adapter seams
- Add a storage interface with local implementation identical to current behavior.
- Add R2 implementation behind configuration.
- Add a database interface with local SQLite implementation unchanged.
- Add cloud Postgres migrations and authenticated ownership model.
- Add automated adapter tests before enabling cloud mode.

### Phase 2 — authenticated API
- Add Supabase JWT verification in FastAPI.
- Enforce owner checks for every project and file route.
- Add signed upload/download URLs for large images and exports.
- Keep desktop local mode unauthenticated/local-only.

### Phase 3 — deployable processing container
- Add Docker/Cloud Run configuration and health checks.
- Ensure Qt uses offscreen mode and bundle/load Myanmar fonts reliably.
- Keep OCR ONNX CPU, LaMa/AOT-GAN CPU, and Qt typesetting dependencies in the worker image.
- Add resource limits and graceful handling of Cloud Run request termination.
- Verify temporary files are always cleaned and outputs are persisted before a successful response.

### Phase 4 — iPhone PWA
- Build the standalone responsive PWA and install metadata/service worker.
- Add login, project list, chapter/page selection, uploads, Auto Batch progress/resume, manual editor touch controls, save, and exports.
- Keep UI workflow labels and stage semantics consistent with desktop.

### Phase 5 — regression and cutover
- Run existing desktop tests unchanged.
- Run cloud adapter tests and end-to-end tests with multi-page ZIP/CBZ/EPUB projects.
- Verify original images, OCR regions, translations, glossary, cleaned files, rendered PNGs, history, and exports survive worker restarts.
- Do not call the cloud version production-ready until iPhone Safari tests and restart/resume tests pass.

## Free-tier and data-loss safeguards

- Supabase Free currently includes 500 MB database per project and may pause inactive projects; do not use its database as image storage.
- Cloudflare R2 currently includes 10 GB-month Standard storage and monthly operation allowances; enforce per-user quotas and warn before approaching them.
- Cloud Run free usage is aggregated per billing account; configure budget alerts and hard application-level quotas. Free tier does not mean unlimited or guaranteed zero bill.
- Keep export/download URLs short-lived and private.
- Provide project export/backup before any migration that moves existing desktop data.
- Never delete local project data as part of cloud migration.

## Acceptance criteria

- Desktop app still opens and uses local SQLite/filesystem exactly as before.
- iPhone PWA opens without the desktop app, home PC, or Tailscale.
- A user can sign in, create a project, upload a chapter, run the same processing workflow, close Safari, reopen, and resume from saved checkpoints.
- Manual edits and page positions persist and produce the same final PNG as the desktop renderer.
- Project data and files are private to the authenticated owner.
- Free-tier quotas and possible overages are visible and bounded.


## Manual editor touch-interaction contract

The standalone iPhone editor must implement the same geometry model as the desktop editor, but use touch-first interaction rather than merely scaling the desktop controls:

- A single-finger drag moves the selected text region; dragging the dedicated corner handle resizes it.
- The active pointer is tracked for the full gesture, with browser page scrolling and text selection suppressed only while manipulating a region.
- On touch devices, show a floating drag preview above the finger so the finger does not hide the target position.
- Use a large resize hit target suitable for a fingertip, while retaining precise mouse interaction on desktop.
- Keep the original image and output image coordinate systems stable across zoom, fit, viewport resize, and scroll. Convert pointer deltas through the rendered-image scale before updating source-image coordinates.
- Persist geometry changes into the page's editable stage draft and checkpoint; do not lose them when changing pages, reloading, or resuming a batch.
- Undo/redo must include region position, width, height, and font scale.
- Do not trigger a full render for every pointer-move event. Update the on-screen geometry during the gesture and render/save once when the gesture ends.

Acceptance checks on iPhone Safari: move a bubble without scrolling the page; resize it using the corner handle; confirm the floating preview remains visible above the finger; zoom the image and repeat; navigate away and back and confirm the saved geometry remains unchanged.
