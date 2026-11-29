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



def build_speech_text_mask(
    image: np.ndarray,
    regions: list[dict],
    padding_ratio: float = 0.02,
) -> np.ndarray:
    """Mask only dark English glyph pixels inside likely light speech balloons.

    This deliberately skips non-Latin SFX and text over artwork. It is conservative:
    uncertain regions are left untouched rather than risking damage to the drawing.
    """
    height, width = image.shape[:2]
    mask = np.zeros((height, width), dtype=np.uint8)
    for region in _iter_mask_regions(regions):
        text = str(region.get("text", "") or "").strip()
        # English dialogue only; Korean/Japanese/Chinese SFX are intentionally ignored.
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

        # Confirm the text sits on a light, low-saturation balloon rather than artwork.
        margin_x = max(8, int(w * 0.35))
        margin_y = max(8, int(h * 0.55))
        rx1, ry1 = max(0, x1 - margin_x), max(0, y1 - margin_y)
        rx2, ry2 = min(width, x2 + margin_x), min(height, y2 + margin_y)
        context = image[ry1:ry2, rx1:rx2]
        hsv = cv2.cvtColor(context, cv2.COLOR_BGR2HSV)
        light_neutral = (context[:, :, 0] if False else hsv[:, :, 2] >= 178) & (hsv[:, :, 1] <= 85)
        if float(np.count_nonzero(light_neutral)) / max(1, light_neutral.size) < 0.48:
            continue

        # Segment glyph strokes only within the OCR line box, never the full balloon.
        roi = image[y1:y2, x1:x2]
        gray = cv2.cvtColor(roi, cv2.COLOR_BGR2GRAY)
        block = min(31, min(gray.shape[0], gray.shape[1]))
        if block % 2 == 0:
            block -= 1
        if block < 3:
            continue
        adaptive = cv2.adaptiveThreshold(
            gray, 255, cv2.ADAPTIVE_THRESH_GAUSSIAN_C,
            cv2.THRESH_BINARY_INV, block, 11
        )
        dark = cv2.threshold(gray, 150, 255, cv2.THRESH_BINARY_INV)[1]
        glyphs = cv2.bitwise_and(adaptive, cv2.dilate(dark, np.ones((3, 3), np.uint8), iterations=1))
        count, labels, stats, _ = cv2.connectedComponentsWithStats(glyphs, 8)
        filtered = np.zeros_like(glyphs)
        for component in range(1, count):
            area = int(stats[component, cv2.CC_STAT_AREA])
            if area >= 2:
                filtered[labels == component] = 255
        if not np.any(filtered):
            continue
        # A one-pixel expansion catches anti-aliased edges without blanking the box.
        filtered = cv2.dilate(filtered, np.ones((3, 3), np.uint8), iterations=1)
        pad_x = max(0, int(w * padding_ratio))
        pad_y = max(0, int(h * padding_ratio))
        mx1, my1 = max(0, x1 - pad_x), max(0, y1 - pad_y)
        mx2, my2 = min(width, x2 + pad_x), min(height, y2 + pad_y)
        target = mask[my1:my2, mx1:mx2]
        offset_x, offset_y = x1 - mx1, y1 - my1
        target[offset_y:offset_y + h, offset_x:offset_x + w] = cv2.bitwise_or(
            target[offset_y:offset_y + h, offset_x:offset_x + w], filtered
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
