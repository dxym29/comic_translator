from __future__ import annotations

from functools import lru_cache
from typing import Any

import numpy as np


_LANGUAGE_ALIASES = {
    "english": "en", "en": "en",
    "japanese": "japan", "japan": "japan", "ja": "japan",
    "chinese": "ch", "ch": "ch",
    "korean": "korean", "ko": "korean",
    "thai": "th", "th": "th",
    "other": "en",
}
_PP_OCRV6_LANGUAGES = {"en", "japan", "ch"}


def normalize_language(language: str | None) -> str:
    key = str(language or "en").strip().lower()
    try:
        return _LANGUAGE_ALIASES[key]
    except KeyError as exc:
        raise ValueError(f"Unsupported OCR language: {language}") from exc


def model_label(language: str | None = "en") -> str:
    lang = normalize_language(language)
    version = "PP-OCRv6" if lang in _PP_OCRV6_LANGUAGES else "PP-OCRv5"
    return f"{version} · ONNX Runtime CPU · {lang}"


@lru_cache(maxsize=5)
def _build_engine(language: str):
    try:
        from paddleocr import PaddleOCR
    except ImportError as exc:
        raise RuntimeError(
            "PaddleOCR is not installed. Run: pip install -r backend/requirements-ocr-cpu.txt"
        ) from exc
    try:
        import onnxruntime  # noqa: F401
    except ImportError as exc:
        raise RuntimeError(
            "ONNX Runtime is not installed. Run: pip install -r backend/requirements-ocr-cpu.txt"
        ) from exc

    version = "PP-OCRv6" if language in _PP_OCRV6_LANGUAGES else "PP-OCRv5"
    try:
        return PaddleOCR(
            lang=language,
            ocr_version=version,
            engine="onnxruntime",
            use_doc_orientation_classify=False,
            use_doc_unwarping=False,
            use_textline_orientation=False,
        )
    except Exception as exc:
        raise RuntimeError(
            f"Could not initialize {version} for '{language}' with ONNX Runtime CPU: {exc}"
        ) from exc


def _result_payload(result: Any) -> dict:
    payload = getattr(result, "json", None)
    if callable(payload):
        payload = payload()
    if payload is None and isinstance(result, dict):
        payload = result
    if not isinstance(payload, dict):
        return {}
    nested = payload.get("res")
    return nested if isinstance(nested, dict) else payload


def _as_list(value: Any) -> list:
    if value is None:
        return []
    if isinstance(value, np.ndarray):
        return value.tolist()
    return list(value)


def _box_from_polygon(polygon: Any) -> tuple[int, int, int, int] | None:
    points = np.asarray(polygon, dtype=float).reshape(-1, 2)
    if points.size == 0:
        return None
    x1 = max(0, int(np.floor(points[:, 0].min())))
    y1 = max(0, int(np.floor(points[:, 1].min())))
    x2 = max(x1 + 1, int(np.ceil(points[:, 0].max())))
    y2 = max(y1 + 1, int(np.ceil(points[:, 1].max())))
    return x1, y1, x2 - x1, y2 - y1


def _speech_bubble_bounds(image: np.ndarray, text_bounds: tuple[int, int, int, int]) -> tuple[int, int, int, int] | None:
    """Find a closed speech-balloon outline enclosing an OCR text cluster."""
    try:
        import cv2
        x, y, w, h = text_bounds
        image_h, image_w = image.shape[:2]
        gray = cv2.cvtColor(image, cv2.COLOR_BGR2GRAY) if image.ndim == 3 else image
        # Dark comic ink outlines become closed contours; a small close repairs tiny gaps.
        ink = cv2.threshold(gray, 190, 255, cv2.THRESH_BINARY_INV)[1]
        ink = cv2.morphologyEx(ink, cv2.MORPH_CLOSE, np.ones((3, 3), np.uint8), iterations=1)
        contours, _ = cv2.findContours(ink, cv2.RETR_LIST, cv2.CHAIN_APPROX_SIMPLE)
        cx, cy = x + w / 2, y + h / 2
        text_area = max(1, w * h)
        # A speech balloon should be reasonably close to its text cluster.
        # Without this bound, the enclosing comic panel/page contour can be
        # mistaken for a balloon, placing translated text outside the bubble.
        max_bubble_area = min(image_w * image_h * 0.18, text_area * 180)
        candidates = []
        for contour in contours:
            bx, by, bw, bh = cv2.boundingRect(contour)
            box_area = bw * bh
            if bw < w * 1.25 or bh < h * 1.25:
                continue
            if box_area > max_bubble_area:
                continue
            if bx > cx or by > cy or bx + bw < cx or by + bh < cy:
                continue
            if box_area < text_area * 1.5 or box_area > image_w * image_h * 0.45:
                continue
            if not (0.35 <= bw / max(1, bh) <= 4.5):
                continue
            if cv2.contourArea(contour) < text_area * 0.45:
                continue
            # Prefer the smallest enclosing outline, not a panel border or large background shape.
            candidates.append((box_area, (bx, by, bw, bh)))
        if not candidates:
            return None
        return min(candidates, key=lambda item: item[0])[1]
    except Exception:
        return None


def recognize_image(image: np.ndarray, language: str = "en") -> list[dict]:
    if image is None or image.size == 0:
        raise ValueError("The uploaded image is empty.")
    lang = normalize_language(language)
    engine = _build_engine(lang)
    results = engine.predict(image)
    regions: list[dict] = []

    for page in results or []:
        payload = _result_payload(page)
        polygons = _as_list(payload.get("rec_polys")) or _as_list(payload.get("dt_polys"))
        texts = _as_list(payload.get("rec_texts"))
        scores = _as_list(payload.get("rec_scores"))
        boxes = _as_list(payload.get("rec_boxes"))

        count = max(len(polygons), len(boxes), len(texts))
        for index in range(count):
            box = None
            if index < len(polygons):
                box = _box_from_polygon(polygons[index])
            elif index < len(boxes):
                raw = np.asarray(boxes[index]).reshape(-1)
                if raw.size >= 4:
                    x1, y1, x2, y2 = [int(value) for value in raw[:4]]
                    box = (max(0, x1), max(0, y1), max(1, x2 - x1), max(1, y2 - y1))
            if box is None:
                continue
            text = str(texts[index]).strip() if index < len(texts) else ""
            if not text:
                continue
            try:
                confidence = float(scores[index]) if index < len(scores) else None
            except (TypeError, ValueError):
                confidence = None
            regions.append({
                "index": len(regions),
                "x": box[0], "y": box[1],
                "width": box[2], "height": box[3],
                "text": text,
                "confidence": confidence,
                "reading_order": 0,
                "kind": "speech",
                "status": "detected",
            })

    # Stable top-to-bottom, then left-to-right order for English reading flow.
    regions.sort(key=lambda item: (item["y"] + item["height"] / 2, item["x"]))

    # OCR detects individual text lines, not whole speech balloons. Group nearby
    # vertically stacked lines for translation and lettering, while preserving
    # tight x/y/width/height boxes for text removal.
    count = len(regions)
    parent = list(range(count))

    def find(index: int) -> int:
        while parent[index] != index:
            parent[index] = parent[parent[index]]
            index = parent[index]
        return index

    def union(left: int, right: int) -> None:
        root_left, root_right = find(left), find(right)
        if root_left != root_right:
            parent[root_right] = root_left

    # OCR line boxes can have very different widths. Lazily inspect the
    # enclosing balloon only when the cheaper text-column rule cannot group
    # a nearby pair, avoiding repeated full-image contour scans for every line.
    line_bubbles: dict[int, tuple[int, int, int, int] | None] = {}

    def line_bubble(index: int):
        if index not in line_bubbles:
            r = regions[index]
            line_bubbles[index] = _speech_bubble_bounds(
                image, (r["x"], r["y"], r["width"], r["height"])
            )
        return line_bubbles[index]

    # Identify the white interior of closed speech balloons once per page.
    # OCR line boxes inside the same white component belong to one balloon even
    # when their widths/centers differ substantially (e.g. italic dialogue).
    bubble_component_by_line: dict[int, int | None] = {}
    try:
        import cv2
        gray = cv2.cvtColor(image, cv2.COLOR_BGR2GRAY) if image.ndim == 3 else image
        white = cv2.threshold(gray, 200, 255, cv2.THRESH_BINARY)[1]
        white = cv2.morphologyEx(white, cv2.MORPH_CLOSE, np.ones((3, 3), np.uint8), iterations=1)
        component_count, component_labels, component_stats, _ = cv2.connectedComponentsWithStats(white, 8)
        page_area = int(image.shape[0] * image.shape[1])
    except Exception:
        component_labels = None
        component_stats = None
        page_area = 0

    def line_bubble_component(index: int) -> int | None:
        if index in bubble_component_by_line:
            return bubble_component_by_line[index]
        result = None
        if component_labels is not None and component_stats is not None:
            r = regions[index]
            x1, y1 = max(0, r["x"]), max(0, r["y"])
            x2 = min(image.shape[1], x1 + r["width"])
            y2 = min(image.shape[0], y1 + r["height"])
            labels = component_labels[y1:y2, x1:x2]
            if labels.size:
                ids, counts = np.unique(labels, return_counts=True)
                ranked = sorted(zip(ids.tolist(), counts.tolist()), key=lambda item: item[1], reverse=True)
                for component_id, pixel_count in ranked:
                    if component_id == 0:
                        continue
                    component_area = int(component_stats[component_id, cv2.CC_STAT_AREA])
                    if component_area < 1200 or component_area > page_area * 0.25:
                        continue
                    if pixel_count >= max(20, int(labels.size * 0.08)):
                        result = int(component_id)
                        break
        bubble_component_by_line[index] = result
        return result

    def same_detected_bubble(left: int, right: int) -> bool:
        left_component = line_bubble_component(left)
        right_component = line_bubble_component(right)
        if left_component is not None and left_component == right_component:
            return True
        a_box, b_box = line_bubble(left), line_bubble(right)
        if not a_box or not b_box:
            return False
        ax, ay, aw, ah = a_box
        bx, by, bw, bh = b_box
        ix1, iy1 = max(ax, bx), max(ay, by)
        ix2, iy2 = min(ax + aw, bx + bw), min(ay + ah, by + bh)
        intersection = max(0, ix2 - ix1) * max(0, iy2 - iy1)
        union_area = aw * ah + bw * bh - intersection
        if union_area <= 0 or intersection / union_area < 0.72:
            return False
        acx, acy = ax + aw / 2, ay + ah / 2
        bcx, bcy = bx + bw / 2, by + bh / 2
        return abs(acx - bcx) <= max(8, min(aw, bw) * 0.12) and abs(acy - bcy) <= max(8, min(ah, bh) * 0.12)

    for left in range(count):
        a = regions[left]
        ax1, ay1 = a["x"], a["y"]
        ax2, ay2 = ax1 + a["width"], ay1 + a["height"]
        acx = (ax1 + ax2) / 2
        for right in range(left + 1, count):
            b = regions[right]
            bx1, by1 = b["x"], b["y"]
            bx2, by2 = bx1 + b["width"], by1 + b["height"]
            max_line_height = max(a["height"], b["height"])
            if by1 - ay2 > max(48, int(max_line_height * 3.0)):
                break
            vertical_gap = max(0, max(ay1, by1) - min(ay2, by2))
            if vertical_gap > max(24, int(max_line_height * 2.2)):
                continue
            overlap = max(0, min(ax2, bx2) - max(ax1, bx1))
            overlap_ratio = overlap / max(1, min(a["width"], b["width"]))
            bcx = (bx1 + bx2) / 2
            narrower_width = min(a["width"], b["width"])
            center_limit = max(14, int(narrower_width * 0.24))
            # Merge centered lines cheaply; otherwise use the detected balloon
            # contour to catch short/long lines that do not horizontally overlap.
            same_text_column = overlap_ratio >= 0.18 and abs(acx - bcx) <= center_limit
            if same_text_column or same_detected_bubble(left, right):
                union(left, right)

    clusters: dict[int, list[int]] = {}
    for index in range(count):
        clusters.setdefault(find(index), []).append(index)

    ordered_clusters = sorted(
        clusters.values(),
        key=lambda members: min(
            (regions[i]["y"] + regions[i]["height"] / 2, regions[i]["x"])
            for i in members
        ),
    )
    for bubble_number, members in enumerate(ordered_clusters, start=1):
        x1 = min(regions[i]["x"] for i in members)
        y1 = min(regions[i]["y"] for i in members)
        x2 = max(regions[i]["x"] + regions[i]["width"] for i in members)
        y2 = max(regions[i]["y"] + regions[i]["height"] for i in members)
        # Use the actual enclosing balloon contour where detectable. OCR text bounds
        # alone are too small and place the Myanmar lettering over the source text.
        detected_bubble = _speech_bubble_bounds(image, (x1, y1, x2 - x1, y2 - y1))
        if detected_bubble:
            bubble_x, bubble_y, bubble_w, bubble_h = detected_bubble
            bubble_x2, bubble_y2 = bubble_x + bubble_w, bubble_y + bubble_h
        else:
            line_height = max(regions[i]["height"] for i in members)
            pad_x = max(18, int(line_height * 1.8))
            pad_y = max(14, int(line_height * 1.4))
            bubble_x = max(0, x1 - pad_x)
            bubble_y = max(0, y1 - pad_y)
            bubble_x2 = min(int(image.shape[1]), x2 + pad_x)
            bubble_y2 = min(int(image.shape[0]), y2 + pad_y)
        for index in members:
            regions[index]["index"] = index
            regions[index]["reading_order"] = index + 1
            regions[index]["bubble_id"] = f"bubble-{bubble_number}"
            regions[index]["bubble_x"] = bubble_x
            regions[index]["bubble_y"] = bubble_y
            regions[index]["bubble_width"] = max(1, bubble_x2 - bubble_x)
            regions[index]["bubble_height"] = max(1, bubble_y2 - bubble_y)
    return regions
