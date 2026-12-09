# Migration: AWS → Vercel + Render + Supabase

| Layer | Before | After |
|---|---|---|
| Frontend | S3 + CloudFront | **Vercel** (`ui/vercel.json`) |
| Backend | Lambda + API Gateway (Mangum) | **Render**, Docker (`render.yaml`) |
| Database | Neon Postgres | **Supabase Postgres** |
| Cache (deep dives, chunk cache) | S3 bucket | **Supabase Storage** (S3-compatible, same keys) |
| Scheduled crawls | EventBridge (6h + daily) | **GitHub Actions** → `POST /api/admin/cron/{refresh,backfill}` |
| Backups | none | **GitHub Actions**, daily encrypted DB + Storage archive |
| Keep-alive | n/a | **cron-job.org** pinging `/` every 10 min |
| Auth | Firebase | Firebase (unchanged, add the new domain) |

Do the steps in order. Total time ≈ 45 min.

---

## 1. Supabase

1. Create a project at https://supabase.com/dashboard. Pick a region near you (e.g. `ap-south-1` Mumbai)
   and save the DB password.
2. **Database URL** — click **Connect** → **Session pooler** and copy the URI:
   `postgresql://postgres.<ref>:<password>@aws-N-<region>.pooler.supabase.com:5432/postgres` (`aws-0` or `aws-1`; copy it exactly)
   > ⚠️ Do **not** use the "Direct connection" string. It's IPv6-only and Render can't reach it.
3. **Storage bucket** — Storage → **New bucket** → name `saraswati-cache`, keep it **private**.
4. **S3 keys** — Storage → **Settings** → *S3 Connection*: enable it, note the **Endpoint** and **Region**,
   then **New access key** and save the Access key ID + Secret.

## 2. Local `.env`

Edit `.env`:

```bash
# Rename the old Neon URL (the migration script reads it from here)
NEON_DATABASE_URL=postgresql://...neon.tech/neondb?sslmode=require

# New targets
DATABASE_URL=postgresql://postgres.<ref>:<password>@aws-1-<region>.pooler.supabase.com:5432/postgres
S3_BUCKET_NAME=saraswati-cache
S3_ENDPOINT_URL=https://<ref>.supabase.co/storage/v1/s3
S3_REGION=<region from step 1.4>
S3_ACCESS_KEY_ID=...
S3_SECRET_ACCESS_KEY=...

# Shared secret for admin/cron endpoints. Generate with: openssl rand -hex 32
ADMIN_TOKEN=...
```

Keep `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` / `AWS_REGION` for now. Step 3 tries them.

## 3. Copy the data

```bash
research/.venv/bin/python -m pip install -r requirements.txt
research/.venv/bin/python scripts/migrate_to_supabase.py
```

This creates the schema, copies `papers` + `deep_dives_index` from Neon, creates the bucket if needed,
copies `deep_dives/` and `chunker/` from the old AWS bucket (if the account is still reachable),
and uploads your local `data/cache/deep_dives/*.json`. It's safe to re-run.

- No AWS access? Add `--skip-aws`. Any deep dive listed in the index but missing from Storage
  is regenerated the first time someone opens it.

> After migrating, comment out `DATABASE_URL` and `S3_*` in `.env` for local development.
> Otherwise `./start.sh` reads from and writes to the production database. With them unset, local dev uses SQLite + disk.

## 4. Render (backend)

1. https://dashboard.render.com → **New** → **Blueprint** → select this repo (it reads `render.yaml`).
   - Change `region:` in `render.yaml` first if Singapore isn't the closest region to your Supabase project.
2. Fill in the prompted secrets: the same values as `.env` (`DATABASE_URL`, `S3_*`, `ADMIN_TOKEN`, LLM keys).
   `GITHUB_TOKEN` is optional but recommended: without it, GitHub star enrichment is limited to 60 requests/hour.
3. Wait for the deploy, then check:
   ```bash
   curl https://saraswati-backend.onrender.com/health
   # → database_paper_count > 0, deep_dive_cache_count > 0
   ```

## 5. Vercel (frontend)

1. https://vercel.com/new → import the repo.
2. **Root Directory: `ui`**. The Vite framework is auto-detected from `ui/vercel.json`.
3. Environment variables (Production + Preview):
   ```
   VITE_API_URL=https://saraswati-backend.onrender.com
   VITE_FIREBASE_API_KEY=...            (same values as .env)
   VITE_FIREBASE_AUTH_DOMAIN=saraswati-593cc.firebaseapp.com
   VITE_FIREBASE_PROJECT_ID=saraswati-593cc
   VITE_FIREBASE_STORAGE_BUCKET=saraswati-593cc.firebasestorage.app
   VITE_FIREBASE_MESSAGING_SENDER_ID=...
   VITE_FIREBASE_APP_ID=...
   ```
4. Deploy.

## 6. Firebase

Console → Authentication → **Settings** → **Authorized domains** → add `<your-project>.vercel.app`
(and any custom domain). Without this step, Google sign-in fails on the new domain.

## 7. GitHub Actions secrets

Repo → Settings → Secrets and variables → Actions → **New repository secret**:

| Secret | Value |
|---|---|
| `API_URL` | `https://saraswati-backend.onrender.com` (no trailing slash) |
| `ADMIN_TOKEN` | same as Render |
| `DATABASE_URL` | Supabase pooler URL |
| `S3_BUCKET_NAME` / `S3_ENDPOINT_URL` / `S3_REGION` / `S3_ACCESS_KEY_ID` / `S3_SECRET_ACCESS_KEY` | same as Render |
| `BACKUP_PASSPHRASE` | a long random string. **Store it in your password manager**, since backups can't be decrypted without it |

Then go to **Actions** → run **Scheduled jobs** (job: `refresh`) and **Backup** once manually. Both should pass.

## 8. Keep-alive pinger

Render's free tier sleeps after 15 min idle, which means a ~1 min cold start for the next visitor.
On https://cron-job.org (free), create a job: `GET https://saraswati-backend.onrender.com/` every **10 minutes**.
(One always-on service uses ~744 h/month, within Render's 750 free hours.)

We don't use GitHub Actions for this because its scheduled runs can be delayed by 10–30 minutes.

## 9. Verify everything works

- [ ] Landing page + trending feed load
- [ ] Search returns papers
- [ ] Open an existing deep dive (served from Storage)
- [ ] Generate a **new** deep dive; the progress stream updates live
- [ ] Agent chat streams tokens
- [ ] Sign in with Google / email; profile loads (Firestore)
- [ ] `Scheduled jobs` and `Backup` workflows are green

## 10. Decommission AWS + Neon

AWS keeps billing for running resources after the free trial ends. Once step 9 passes:

1. AWS console (us-east-1): delete the **CloudFront** distribution (disable first), **S3** buckets
   `saraswati-frontend-*` and `saraswati-cache-*`, **Lambda** `saraswati-backend`, **API Gateway**
   `saraswati-api`, **ECR** repo `saraswati-backend`, **EventBridge** rules `saraswati-*`, and the IAM role
   `saraswati-lambda-execution-role`. Or close the account.
2. Deactivate the AWS access keys and remove `AWS_*` from `.env`.
3. Keep Neon for ~2 weeks as a fallback, then delete it and remove `NEON_DATABASE_URL`.

The old deploy files are backed up in `.cache/aws_legacy/` (gitignored).

---

## Restoring a backup

```bash
# Download the artifact from Actions → Backup → run → Artifacts, then:
gpg --decrypt saraswati-backup-YYYY-MM-DD.tar.gz.gpg | tar xzf -
# Database
docker run --rm -i -e DATABASE_URL postgres:17 \
  sh -c 'pg_restore --no-owner --no-privileges --clean --if-exists -d "$DATABASE_URL"' < backup/db.dump
# Storage
aws s3 sync backup/storage "s3://$S3_BUCKET_NAME" --endpoint-url "$S3_ENDPOINT_URL"
```

## Free-tier limits to be aware of

- **Render**: 512 MB RAM. The app uses ~200 MB idle; large PDFs during deep dives add more. If you see
  OOM restarts in the Render logs, move to a paid instance or Hugging Face Spaces (Docker, 16 GB, free).
- **Supabase**: 500 MB database, 1 GB Storage. The project pauses after 7 days of no activity; the 6-hourly crawl prevents that.
- **GitHub Actions**: scheduled workflows are disabled after 60 days without commits to the repo.
  GitHub emails a warning first. Re-enable them from the Actions tab.
- **Vercel Hobby**: non-commercial use only.
