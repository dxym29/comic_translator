from __future__ import annotations

import cv2
import numpy as np


def _iter_mask_regions(regions: list[dict]):
    """Prefer original OCR line boxes over a merged group rectangle."""
    for region in regions:
        nested = region.get("mask_regions")
        if isinstance(nested, list) and nested:
            for line in nested:
                if isinstance(line, dict):
                    yield line
        else:
            yield region


def build_text_mask(
    image_shape: tuple[int, ...],
    regions: list[dict],
    padding_ratio: float = 0.04,
) -> np.ndarray:
    height, width = image_shape[:2]
    mask = np.zeros((height, width), dtype=np.uint8)
    for region in _iter_mask_regions(regions):
        try:
            x = int(region.get("x", 0))
            y = int(region.get("y", 0))
            w = int(region.get("width", 0))
            h = int(region.get("height", 0))
        except (TypeError, ValueError):
            continue
        if w <= 0 or h <= 0:
            continue
        pad_x = max(1, int(w * padding_ratio))
        pad_y = max(1, int(h * padding_ratio))
        x1, y1 = max(0, x - pad_x), max(0, y - pad_y)
        x2, y2 = min(width, x + w + pad_x), min(height, y + h + pad_y)
        if x2 > x1 and y2 > y1:
            cv2.rectangle(mask, (x1, y1), (x2, y2), 255, thickness=-1)
    return mask



def _flat_background_lab(
    image: np.ndarray,
    x1: int,
    y1: int,
    x2: int,
    y2: int,
) -> np.ndarray | None:
    """Return the dominant Lab color around a text box only when its background is flat."""
    height, width = image.shape[:2]
    box_width, box_height = x2 - x1, y2 - y1
    margin_x = max(6, min(40, int(box_width * 0.30)))
    margin_y = max(5, min(28, int(box_height * 0.45)))
    rx1, ry1 = max(0, x1 - margin_x), max(0, y1 - margin_y)
    rx2, ry2 = min(width, x2 + margin_x), min(height, y2 + margin_y)
    context = image[ry1:ry2, rx1:rx2]
    if context.size == 0:
        return None

    lab = cv2.cvtColor(context, cv2.COLOR_BGR2LAB).astype(np.float32)
    ring = np.ones(lab.shape[:2], dtype=bool)
    inner_x1, inner_y1 = x1 - rx1, y1 - ry1
    inner_x2, inner_y2 = x2 - rx1, y2 - ry1
    # Exclude the OCR box plus a tiny safety margin so glyph pixels do not
    # contaminate the estimate of the surrounding background color.
    inner_x1, inner_y1 = max(0, inner_x1 - 2), max(0, inner_y1 - 2)
    inner_x2, inner_y2 = min(ring.shape[1], inner_x2 + 2), min(ring.shape[0], inner_y2 + 2)
    ring[inner_y1:inner_y2, inner_x1:inner_x2] = False
    samples = lab[ring]
    if samples.shape[0] < 24:
        return None

    background = np.median(samples, axis=0)
    distance = np.linalg.norm(samples - background, axis=1)
    # A dominant, nearly constant color is a good signal for a plain text
    # panel/balloon; textured artwork and gradients fail this conservative test.
    uniform_fraction = float(np.count_nonzero(distance <= 18.0)) / float(distance.size)
    if uniform_fraction < 0.70:
        return None
    return background


def build_speech_text_mask(
    image: np.ndarray,
    regions: list[dict],
    padding_ratio: float = 0.02,
) -> np.ndarray:
    """Mask contrasting glyphs only when the area around the OCR box is flat.

    The background may be white, black, blue, or any other solid color. Regions
    on textured/illustrated backgrounds are deliberately skipped to protect
    lettering that is part of the original artwork.
    """
    height, width = image.shape[:2]
    mask = np.zeros((height, width), dtype=np.uint8)
    for region in _iter_mask_regions(regions):
        text = str(region.get("text", "") or "").strip()
        # Keep the existing conservative scope: English reader-facing text only.
        if not any("A" <= ch <= "Z" or "a" <= ch <= "z" for ch in text):
            continue
        if str(region.get("kind", "speech")).lower() in {"sound_effect", "sfx", "onomatopoeia"}:
            continue
        try:
            x, y = int(region.get("x", 0)), int(region.get("y", 0))
            w, h = int(region.get("width", 0)), int(region.get("height", 0))
        except (TypeError, ValueError):
            continue
        if w < 2 or h < 2:
            continue
        x1, y1 = max(0, x), max(0, y)
        x2, y2 = min(width, x + w), min(height, y + h)
        if x2 <= x1 or y2 <= y1:
            continue

        background_lab = _flat_background_lab(image, x1, y1, x2, y2)
        if background_lab is None:
            continue

        roi = image[y1:y2, x1:x2]
        roi_lab = cv2.cvtColor(roi, cv2.COLOR_BGR2LAB).astype(np.float32)
        contrast = np.linalg.norm(roi_lab - background_lab, axis=2)
        glyphs = np.where(contrast >= 22.0, 255, 0).astype(np.uint8)
        foreground_fraction = float(np.count_nonzero(glyphs)) / float(glyphs.size)
        # A text box should contain foreground strokes plus background, not a
        # large artwork object or a wholesale color transition.
        if foreground_fraction < 0.001 or foreground_fraction > 0.55:
            continue

        count, labels, stats, _ = cv2.connectedComponentsWithStats(glyphs, 8)
        filtered = np.zeros_like(glyphs)
        for component in range(1, count):
            area = int(stats[component, cv2.CC_STAT_AREA])
            if area >= 2:
                filtered[labels == component] = 255
        if not np.any(filtered):
            continue

        # Catch anti-aliased edges without blanking the surrounding flat panel.
        filtered = cv2.dilate(filtered, np.ones((3, 3), np.uint8), iterations=1)
        pad_x = max(0, int(w * padding_ratio))
        pad_y = max(0, int(h * padding_ratio))
        mx1, my1 = max(0, x1 - pad_x), max(0, y1 - pad_y)
        mx2, my2 = min(width, x2 + pad_x), min(height, y2 + pad_y)
        target = mask[my1:my2, mx1:mx2]
        offset_x, offset_y = x1 - mx1, y1 - my1
        target[offset_y:offset_y + (y2 - y1), offset_x:offset_x + (x2 - x1)] = cv2.bitwise_or(
            target[offset_y:offset_y + (y2 - y1), offset_x:offset_x + (x2 - x1)],
            filtered,
        )
    return mask

def remove_text(
    image: np.ndarray,
    regions: list[dict],
    inpaint_radius: float = 3.0,
    padding_ratio: float = 0.04,
) -> np.ndarray:
    if image is None or image.size == 0:
        raise ValueError("The source image is empty.")
    if not regions:
        return image.copy()
    mask = build_text_mask(image.shape, regions, padding_ratio=padding_ratio)
    if not np.any(mask):
        return image.copy()
    return cv2.inpaint(image, mask, inpaint_radius, cv2.INPAINT_TELEA)
