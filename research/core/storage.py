"""
Object storage client for the persistent cache (deep dives, chunk cache).

Works with any S3-compatible store. In production this is Supabase Storage:
    S3_BUCKET_NAME        bucket name (e.g. "saraswati-cache")
    S3_ENDPOINT_URL       https://<project-ref>.supabase.co/storage/v1/s3
    S3_REGION             the Supabase project region (e.g. "ap-south-1")
    S3_ACCESS_KEY_ID      Storage > S3 Connection > access keys
    S3_SECRET_ACCESS_KEY

When S3_BUCKET_NAME is unset, callers fall back to local disk only.
"""
import logging
import os
from typing import Optional

logger = logging.getLogger(__name__)

_client = None
_initialized = False


def get_bucket_name() -> Optional[str]:
    return os.getenv("S3_BUCKET_NAME") or None


def get_s3_client():
    """Return a shared boto3 S3 client, or None if object storage is not configured."""
    global _client, _initialized
    if _initialized:
        return _client
    _initialized = True

    if not get_bucket_name():
        return None
    try:
        import boto3
        from botocore.config import Config

        _client = boto3.client(
            "s3",
            endpoint_url=os.getenv("S3_ENDPOINT_URL") or None,
            region_name=os.getenv("S3_REGION") or None,
            aws_access_key_id=os.getenv("S3_ACCESS_KEY_ID") or None,
            aws_secret_access_key=os.getenv("S3_SECRET_ACCESS_KEY") or None,
            config=Config(
                # Supabase Storage (and most non-AWS S3 stores) require path-style URLs
                s3={"addressing_style": "path"},
                retries={"max_attempts": 3},
                # boto3 >= 1.36 sends CRC checksums by default, which non-AWS stores may reject
                request_checksum_calculation="when_required",
                response_checksum_validation="when_required",
            ),
        )
        logger.info(f"Object storage enabled: bucket '{get_bucket_name()}' at {os.getenv('S3_ENDPOINT_URL') or 'AWS S3'}")
    except Exception as e:
        logger.warning(f"Failed to initialize S3 client: {e}. Falling back to disk cache.")
        _client = None
    return _client
