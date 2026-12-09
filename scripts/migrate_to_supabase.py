"""
One-time migration: Neon Postgres + AWS S3 cache  →  Supabase Postgres + Supabase Storage.

Reads target settings from .env (DATABASE_URL, S3_*), see MIGRATION.md.
Every step is idempotent — re-running only fills in what's missing.

    research/.venv/bin/python scripts/migrate_to_supabase.py            # all steps
    research/.venv/bin/python scripts/migrate_to_supabase.py --skip-aws # no AWS access

Steps:
  1. Create schema on Supabase and copy `papers` + `deep_dives_index` rows from Neon
     (source: NEON_DATABASE_URL or --from-db).
  2. Create the Storage bucket if missing.
  3. Copy `deep_dives/` and `chunker/` objects from the old AWS S3 cache bucket
     (uses AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY / AWS_REGION; skipped on failure).
  4. Upload local data/cache/deep_dives/*.json that are missing from Storage, and index them.
"""
import argparse
import json
import os
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from dotenv import load_dotenv

load_dotenv(ROOT / ".env")

from research.core.db import IS_POSTGRES, DATABASE_URL, init_db, get_connection  # noqa: E402
from research.core.storage import get_s3_client, get_bucket_name  # noqa: E402

TABLES = {"papers": "id", "deep_dives_index": "paper_id"}
S3_PREFIXES = ("deep_dives/", "chunker/")


def step(msg: str):
    print(f"\n━━ {msg}")


def copy_database(source_url: str):
    import psycopg2
    from psycopg2.extras import execute_values

    step("1/4  Copying Postgres tables from Neon → Supabase")
    init_db()
    print("  ✅ Schema ready on Supabase")

    src = psycopg2.connect(source_url)
    dst = get_connection()
    try:
        for table, pk in TABLES.items():
            with src.cursor() as sc:
                sc.execute(f"SELECT * FROM {table}")
                cols = [d[0] for d in sc.description]
                rows = sc.fetchall()
            with dst.cursor() as dc:
                dc.execute(f"SELECT column_name FROM information_schema.columns WHERE table_name = %s", (table,))
                dst_cols = {r[0] for r in dc.fetchall()}
                keep = [i for i, c in enumerate(cols) if c in dst_cols]
                col_list = ", ".join(cols[i] for i in keep)
                values = [tuple(r[i] for i in keep) for r in rows]
                if values:
                    execute_values(
                        dc,
                        f"INSERT INTO {table} ({col_list}) VALUES %s ON CONFLICT ({pk}) DO NOTHING",
                        values,
                        page_size=500,
                    )
                dc.execute(f"SELECT COUNT(*) FROM {table}")
                total = dc.fetchone()[0]
            dst.commit()
            print(f"  ✅ {table}: {len(rows)} rows read from Neon, {total} rows now in Supabase")
    finally:
        src.close()
        dst.close()


def ensure_bucket(s3, bucket: str):
    step(f"2/4  Ensuring Storage bucket '{bucket}' exists")
    try:
        s3.head_bucket(Bucket=bucket)
        print("  ✅ Bucket exists")
    except Exception:
        s3.create_bucket(Bucket=bucket)
        print("  ✅ Bucket created (private)")


def list_keys(client, bucket: str, prefix: str) -> set[str]:
    keys = set()
    for page in client.get_paginator("list_objects_v2").paginate(Bucket=bucket, Prefix=prefix):
        keys.update(o["Key"] for o in page.get("Contents", []))
    return keys


def copy_from_aws(dst, dst_bucket: str, old_bucket: str | None):
    import boto3

    step("3/4  Copying cache objects from old AWS S3 bucket")
    try:
        session = boto3.Session(
            aws_access_key_id=os.getenv("AWS_ACCESS_KEY_ID"),
            aws_secret_access_key=os.getenv("AWS_SECRET_ACCESS_KEY"),
            region_name=os.getenv("AWS_REGION") or "us-east-1",
        )
        if not old_bucket:
            account = session.client("sts").get_caller_identity()["Account"]
            old_bucket = f"saraswati-cache-{account}-{session.region_name}"
        src = session.client("s3")
        src.head_bucket(Bucket=old_bucket)
    except Exception as e:
        print(f"  ⚠️  AWS S3 not reachable ({e.__class__.__name__}: {e}).")
        print("     Skipping — deep dives indexed in the DB but missing from Storage will regenerate on open.")
        return

    print(f"  Source bucket: {old_bucket}")
    for prefix in S3_PREFIXES:
        existing = list_keys(dst, dst_bucket, prefix)
        copied = 0
        for key in sorted(list_keys(src, old_bucket, prefix) - existing):
            body = src.get_object(Bucket=old_bucket, Key=key)["Body"].read()
            dst.put_object(Bucket=dst_bucket, Key=key, Body=body, ContentType="application/json")
            copied += 1
        print(f"  ✅ {prefix:<12} copied {copied} new objects ({len(existing)} already present)")


def upload_local_deep_dives(dst, dst_bucket: str, local_dir: Path):
    from dataclasses import fields
    from research.agents.deep_dive import DeepDiveCache, DeepDiveResult

    step(f"4/4  Uploading local deep dives from {local_dir.relative_to(ROOT)}")
    if not local_dir.exists():
        print("  (no local deep dives)")
        return

    cache = DeepDiveCache(cache_dir=str(local_dir))
    existing = list_keys(dst, dst_bucket, "deep_dives/")
    valid_keys = {f.name for f in fields(DeepDiveResult)}
    uploaded = skipped = 0
    for path in sorted(local_dir.glob("*.json")):
        try:
            data = json.loads(path.read_text())
        except Exception:
            continue
        chapters = [c for c in data.get("chapters", []) if isinstance(c, dict) and c.get("title")]
        if data.get("status") == "generating" or len(chapters) < 3:
            skipped += 1
            continue
        result = DeepDiveResult(**{k: v for k, v in data.items() if k in valid_keys})
        if f"deep_dives/{cache._key(result.paper_id)}" in existing:
            continue
        cache.put(result)  # writes Storage + deep_dives_index
        uploaded += 1
    print(f"  ✅ Uploaded {uploaded} deep dives ({skipped} incomplete/placeholder files skipped)")


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--from-db", default=os.getenv("NEON_DATABASE_URL"), help="Source Postgres URL (Neon)")
    ap.add_argument("--old-bucket", default=os.getenv("OLD_S3_BUCKET_NAME"), help="Old AWS cache bucket name")
    ap.add_argument("--skip-db", action="store_true")
    ap.add_argument("--skip-aws", action="store_true")
    ap.add_argument("--local-dir", default=str(ROOT / "data" / "cache" / "deep_dives"))
    args = ap.parse_args()

    if not IS_POSTGRES or "supabase" not in (DATABASE_URL or ""):
        sys.exit("❌ DATABASE_URL in .env must point at Supabase (pooler URL). See MIGRATION.md.")
    s3, bucket = get_s3_client(), get_bucket_name()
    if not s3 or not os.getenv("S3_ENDPOINT_URL"):
        sys.exit("❌ S3_BUCKET_NAME / S3_ENDPOINT_URL / S3_* keys for Supabase Storage are not set in .env.")

    if not args.skip_db:
        if not args.from_db:
            sys.exit("❌ Set NEON_DATABASE_URL in .env (or pass --from-db), or use --skip-db.")
        copy_database(args.from_db)
    ensure_bucket(s3, bucket)
    if not args.skip_aws:
        copy_from_aws(s3, bucket, args.old_bucket)
    upload_local_deep_dives(s3, bucket, Path(args.local_dir))
    print("\n🎉 Migration complete.")


if __name__ == "__main__":
    main()
