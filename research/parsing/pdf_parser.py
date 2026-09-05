"""
PDF parsing for Saraswati.

Uses PyMuPDF (fitz) to extract:
  - Full text from PDF pages
  - Figures/images embedded in the PDF (as base64 PNG)
"""
import base64
import io
import logging
from typing import Optional

logger = logging.getLogger("saraswati.parsing")


def extract_text_from_pdf(pdf_bytes: bytes, max_pages: int = 25) -> str:
    """Extract text from PDF bytes using PyMuPDF."""
    try:
        import fitz
    except ImportError:
        logger.warning("PyMuPDF not installed. Install with: pip install pymupdf")
        return ""

    try:
        doc = fitz.open(stream=pdf_bytes, filetype="pdf")
        pages_to_read = min(len(doc), max_pages)
        text_parts = []
        for page_num in range(pages_to_read):
            page = doc[page_num]
            text_parts.append(page.get_text("text"))
        doc.close()
        full_text = "\n\n".join(text_parts)
        logger.info(f"Extracted {len(full_text)} chars from {pages_to_read} pages")
        return full_text
    except Exception as e:
        logger.error(f"PDF text extraction failed: {e}")
        return ""


def _compress_pixmap_to_jpeg(pix, max_dim: int = 750, quality: int = 75) -> tuple[str, int, int]:
    """Compress PyMuPDF pixmap to max_dim JPEG base64 and return (data_uri, width, height)."""
    try:
        import fitz
        if pix.n >= 5:
            pix = fitz.Pixmap(fitz.csRGB, pix)
        elif pix.n == 1:
            pix = fitz.Pixmap(fitz.csRGB, pix)

        w, h = pix.width, pix.height
        if max(w, h) > max_dim:
            scale = max_dim / float(max(w, h))
            new_w = max(1, int(w * scale))
            new_h = max(1, int(h * scale))
            pix = fitz.Pixmap(pix, new_w, new_h, None)
            w, h = new_w, new_h

        jpeg_bytes = pix.tobytes("jpeg", jpg_quality=quality)
        b64 = base64.b64encode(jpeg_bytes).decode("utf-8")
        return f"data:image/jpeg;base64,{b64}", w, h
    except Exception as e:
        logger.warning(f"Pixmap compression failed: {e}")
        return "", 0, 0


def extract_figures_from_pdf(
    pdf_bytes: bytes,
    max_figures: int = 8,
    min_size: int = 5000,
) -> list[dict]:
    """
    Extract embedded images/figures from PDF.
    Returns list of {"data": base64_png, "page": int, "width": int, "height": int}
    Filters out tiny images (logos, icons, canvas decorations, horizontal dividers)
    using size, dimensions, aspect ratio, page context and color complexity.
    Caps extraction per page to avoid clogging (e.g. from teaser sub-images).
    """
    try:
        import fitz
    except ImportError:
        logger.warning("PyMuPDF not installed")
        return []

    figures = []
    seen_hashes = set()
    extracted_pages = set()
    max_per_page = 2  # Cap per-page figures to avoid teaser component clogging

    try:
        import hashlib
        doc = fitz.open(stream=pdf_bytes, filetype="pdf")
        for page_num in range(min(len(doc), 20)):
            page = doc[page_num]
            image_list = page.get_images(full=True)
            page_extracted = 0

            for img_index, img in enumerate(image_list):
                if len(figures) >= max_figures:
                    break
                if page_extracted >= max_per_page:
                    break

                xref = img[0]
                try:
                    base_image = doc.extract_image(xref)
                    if not base_image:
                        continue

                    width = base_image.get("width", 0)
                    height = base_image.get("height", 0)
                    image_bytes = base_image["image"]

                    # Rule 0: Skip images with no placement rects on the page (unless they are large Form XObjects)
                    rects = page.get_image_rects(xref)
                    if not rects:
                        if width < 300 or height < 200:
                            logger.info(f"Page {page_num+1}: skipping image {xref} with no rects and small pixels ({width}x{height})")
                            continue
                        r = None
                        pt_width = width
                        pt_height = height
                        logger.info(f"Page {page_num+1}: processing form XObject image {xref} ({width}x{height} px)")
                    else:
                        r = rects[0]
                        pt_width = r.width
                        pt_height = r.height

                    # Rule 0.1: Skip small inline images/icons/sub-components (width < 120 pt or height < 80 pt)
                    if pt_width < 120 or pt_height < 80:
                        logger.info(f"Page {page_num+1}: skipping small inline image {xref} (width={pt_width:.1f}, height={pt_height:.1f} pt)")
                        continue

                    # Rule 1: Size in bytes filter
                    if len(image_bytes) < min_size:
                        continue

                    # Rule 2: Minimum dimensions to filter out tiny icons and assets
                    if max(width, height) < 250 or min(width, height) < 120:
                        continue

                    # Rule 3: Aspect Ratio Limit
                    aspect_ratio = width / height if height > 0 else 0
                    if aspect_ratio < 0.25 or aspect_ratio > 4.0:
                        continue

                    # Rule 4: Strict Page 1 logo/header filter
                    if page_num == 0:
                        # If image is in top 30% of page 1, and not huge, skip it (logo)
                        if r and r.y1 < page.rect.height * 0.30:
                            if r.width < page.rect.width * 0.7 or r.height < page.rect.height * 0.35:
                                logger.info(f"Skipping page 1 logo/header at rect {r}")
                                continue

                        if len(image_bytes) < 20000 or width < 500 or height < 300:
                            continue

                    # Rule 5: Color Complexity check to filter out solid blocks, dividers, or single colors
                    try:
                        pix = fitz.Pixmap(doc, xref)
                        colors = set()
                        step_x = max(1, pix.width // 20)
                        step_y = max(1, pix.height // 20)
                        for y in range(0, pix.height, step_y):
                            for x in range(0, pix.width, step_x):
                                colors.add(pix.pixel(x, y))
                        color_count = len(colors)
                    except Exception:
                        color_count = -1

                    if color_count != -1 and color_count < 2:
                        continue

                    # Rule 6: MD5 Deduplication
                    img_hash = hashlib.md5(image_bytes).hexdigest()
                    if img_hash in seen_hashes:
                        continue
                    seen_hashes.add(img_hash)

                    # Compress image to optimized JPEG URI (max 750px width, quality 75)
                    try:
                        pix = fitz.Pixmap(doc, xref)
                        data_uri, c_w, c_h = _compress_pixmap_to_jpeg(pix, max_dim=750, quality=75)
                    except Exception:
                        data_uri = ""

                    if data_uri:
                        figures.append({
                            "data": data_uri,
                            "page": page_num + 1,
                            "width": c_w or width,
                            "height": c_h or height,
                        })
                        page_extracted += 1
                        extracted_pages.add(page_num + 1)

                except Exception as e:
                    logger.debug(f"Failed to extract image {img_index} from page {page_num}: {e}")
                    continue

        # Page-by-page fallback for vector figures (pages with captions but no extracted raster images)
        for page_num in range(min(len(doc), 20)):
            if len(figures) >= max_figures:
                break
            
            page_num_1 = page_num + 1
            if page_num_1 in extracted_pages:
                continue

            page = doc[page_num]
            text = page.get_text("text")
            
            # Use regex to find pages containing Figure captions (e.g. Figure 1, Fig 2, Fig. 3)
            import re
            pattern = re.compile(r"\b(figure|fig\.|fig)\b\s*\d+", re.IGNORECASE)
            has_caption = bool(pattern.search(text))

            if has_caption:
                try:
                    # Find caption rects
                    caption_rects = []
                    for keyword in ["figure", "fig.", "fig "]:
                        rects = page.search_for(keyword)
                        if rects:
                            caption_rects.extend(rects)

                    # Find drawings bounding box to crop only the figure itself
                    drawings = page.get_drawings()
                    draw_rects = []
                    for d in drawings:
                        r = d["rect"]
                        # Ignore lines that span the entire page width/height (borders, dividers)
                        if r.width > page.rect.width * 0.92 or r.height > page.rect.height * 0.92:
                            continue
                        if r.width < 5 or r.height < 5:
                            continue
                        # Ignore running headers (top 8%) and footers/page-nums (bottom 8%)
                        # On page 1 (page_num == 0), ignore top 30% to skip title / logos
                        top_limit = page.rect.height * 0.30 if page_num == 0 else page.rect.height * 0.08
                        bottom_limit = page.rect.height * 0.92
                        if r.y1 < top_limit or r.y0 > bottom_limit:
                            continue
                        draw_rects.append(r)

                    crop_rect = None
                    if draw_rects and caption_rects:
                        # Union all caption rects to get full caption area
                        cap_union = caption_rects[0]
                        for cr in caption_rects[1:]:
                            cap_union = cap_union | cr
                        
                        # Find drawings vertically near the caption (within 450 pt)
                        near_drawings = []
                        for r in draw_rects:
                            dist = min(abs(r.y1 - cap_union.y0), abs(r.y0 - cap_union.y1))
                            if dist < 450:
                                near_drawings.append(r)
                        
                        if near_drawings:
                            bbox = near_drawings[0]
                            for r in near_drawings[1:]:
                                bbox = bbox | r
                            # Union with caption so it is included in crop
                            bbox = bbox | cap_union
                            
                            # Add safety padding
                            padding = 15
                            x0 = max(0, bbox.x0 - padding)
                            y0 = max(0, bbox.y0 - padding)
                            x1 = min(page.rect.width, bbox.x1 + padding)
                            y1 = min(page.rect.height, bbox.y1 + padding)
                            
                            # Ensure width is at least 50% of the page to avoid narrow slivers
                            if (x1 - x0) < page.rect.width * 0.5:
                                center_x = (x0 + x1) / 2
                                half_w = page.rect.width * 0.28
                                x0 = max(0, center_x - half_w)
                                x1 = min(page.rect.width, center_x + half_w)
                                
                            crop_rect = fitz.Rect(x0, y0, x1, y1)

                    if not crop_rect:
                        logger.info(f"Page {page_num_1}: skipping vector fallback because no drawings were found near the caption")
                        continue

                    if crop_rect.width < 80 or crop_rect.height < 80:
                        logger.info(f"Page {page_num_1}: skipping vector fallback because crop area is too small ({crop_rect.width:.1f}x{crop_rect.height:.1f})")
                        continue

                    # Render cropped figure area as compressed JPEG snapshot
                    pix = page.get_pixmap(matrix=fitz.Matrix(1.5, 1.5), clip=crop_rect)
                    data_uri, c_w, c_h = _compress_pixmap_to_jpeg(pix, max_dim=750, quality=75)

                    if data_uri:
                        img_hash = hashlib.md5(data_uri.encode()).hexdigest()
                        if img_hash not in seen_hashes:
                            seen_hashes.add(img_hash)
                            figures.append({
                                "data": data_uri,
                                "page": page_num_1,
                                "width": c_w,
                                "height": c_h,
                            })
                            extracted_pages.add(page_num_1)
                            logger.info(f"Rendered vector figure fallback snapshot for page {page_num_1}")
                except Exception as e:
                    logger.debug(f"Failed to render fallback page {page_num}: {e}")
                    continue

        doc.close()
        logger.info(f"Extracted {len(figures)} unique figures from PDF")
    except Exception as e:
        logger.error(f"PDF figure extraction failed: {e}")

    return figures


def render_first_page_thumbnail(pdf_bytes: bytes, width: int = 200) -> Optional[str]:
    """
    Render the first page of a PDF as a PNG thumbnail.
    Returns base64-encoded PNG data URI, or None on failure.
    """
    try:
        import fitz
    except ImportError:
        return None

    try:
        doc = fitz.open(stream=pdf_bytes, filetype="pdf")
        if len(doc) == 0:
            doc.close()
            return None

        page = doc[0]
        # Scale to desired width
        zoom = width / page.rect.width
        mat = fitz.Matrix(zoom, zoom)
        pix = page.get_pixmap(matrix=mat)
        png_bytes = pix.tobytes("png")
        doc.close()

        b64 = base64.b64encode(png_bytes).decode("utf-8")
        return f"data:image/png;base64,{b64}"
    except Exception as e:
        logger.error(f"Thumbnail render failed: {e}")
        return None