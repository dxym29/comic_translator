from __future__ import annotations

import os
from pathlib import Path
from typing import Any


FONT_FILES = {
    "Noto Sans Myanmar": ["NotoSansMyanmar-Regular.ttf", "NotoSansMyanmar-VF.ttf"],
    "Pyidaungsu": ["Pyidaungsu.ttf", "Pyidaungsu Book.ttf"],
    "Padauk": ["Padauk-Regular.ttf", "Padauk.ttf"],
    "Noto Serif Myanmar": ["NotoSerifMyanmar-Regular.ttf", "NotoSerifMyanmar.ttf"],
}


def _font_path(name: str) -> str | None:
    """Find a font file when needed; installed Windows fonts may have variable filenames."""
    candidates = FONT_FILES.get(name, FONT_FILES["Noto Sans Myanmar"])
    roots = [
        Path("C:/Windows/Fonts"),
        Path.home() / "AppData/Local/Microsoft/Windows/Fonts",
        Path(os.environ.get("LOCALAPPDATA", str(Path.home()))) / "ComicTranslator" / "fonts",
        Path("/usr/share/fonts"),
        Path("/usr/local/share/fonts"),
    ]
    for root in roots:
        if not root.exists():
            continue
        for candidate in candidates:
            found = next((p for p in root.rglob("*") if p.is_file() and p.name.casefold() == candidate.casefold()), None)
            if found:
                return str(found)
        if name.casefold() == "noto sans myanmar":
            found = next((p for p in root.rglob("*") if p.is_file() and
                          p.suffix.casefold() in {".ttf", ".otf", ".ttc"} and
                          "noto" in p.name.casefold() and "myanmar" in p.name.casefold()), None)
            if found:
                return str(found)
    return None


def _installed_family(name: str, database) -> str | None:
    """Match installed family names independently of the font file's filename."""
    wanted = " ".join(name.casefold().replace("-", " ").split())
    for family in database.families():
        normalized = " ".join(family.casefold().replace("-", " ").split())
        if normalized == wanted:
            return family
    aliases = {
        "noto sans myanmar": ("noto sans myanmar", "noto sans myanmar ui"),
        "pyidaungsu": ("pyidaungsu",),
        "padauk": ("padauk",),
    }
    for family in database.families():
        normalized = " ".join(family.casefold().replace("-", " ").split())
        if any(alias in normalized for alias in aliases.get(wanted, (wanted,))):
            return family
    return None


def initialize_text_renderer():
    """Create Qt's text engine on the API main thread; Qt uses HarfBuzz for Myanmar shaping."""
    import os
    os.environ.setdefault("QT_QPA_PLATFORM", "offscreen")
    from PySide6.QtGui import QGuiApplication

    app = QGuiApplication.instance()
    if app is None:
        app = QGuiApplication([])
    return app


def _largest_true_rectangle(mask):
    """Return (x, y, width, height) for the largest all-true rectangle in a 2D mask."""
    height, width = mask.shape
    heights = [0] * width
    best_area = 0
    best = (0, 0, 0, 0)
    for row in range(height):
        for col in range(width):
            heights[col] = heights[col] + 1 if mask[row, col] else 0
        stack = []
        for col in range(width + 1):
            current = heights[col] if col < width else 0
            start = col
            while stack and stack[-1][1] > current:
                left, bar_height = stack.pop()
                area = bar_height * (col - left)
                if area > best_area:
                    best_area = area
                    best = (left, row - bar_height + 1, col - left, bar_height)
                start = left
            stack.append((start, current))
    return best


def _bubble_safe_text_rect(rgb_image, x, y, width, height, fallback_padding):
    """Find a safe inscribed text rectangle inside a white balloon, with a safe fallback."""
    try:
        import cv2
        import numpy as np

        crop = np.asarray(rgb_image.crop((x, y, x + width, y + height)))
        if crop.size == 0:
            return None
        gray = cv2.cvtColor(crop, cv2.COLOR_RGB2GRAY)
        hsv = cv2.cvtColor(crop, cv2.COLOR_RGB2HSV)
        mask = ((gray >= 185) & (hsv[:, :, 1] <= 90)).astype(np.uint8)
        kernel = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (7, 7))
        mask = cv2.morphologyEx(mask, cv2.MORPH_CLOSE, kernel, iterations=2)
        count, labels, stats, _ = cv2.connectedComponentsWithStats(mask, 8)
        crop_area = width * height
        candidates = []
        for component_id in range(1, count):
            area = int(stats[component_id, cv2.CC_STAT_AREA])
            if crop_area * 0.15 <= area <= crop_area * 0.92:
                candidates.append((area, component_id))
        if candidates:
            _, component_id = max(candidates)
            interior = (labels == component_id).astype(np.uint8)
            # Dark lettering inside a balloon creates holes in the white mask.
            # Fill enclosed holes so text pixels do not shrink the safe rectangle.
            padded = np.pad(interior, 1, mode="constant", constant_values=0)
            flood = padded.copy()
            cv2.floodFill(flood, None, (0, 0), 2)
            holes = flood[1:-1, 1:-1] == 0
            interior = (interior.astype(bool) | holes)
            rx, ry, rw, rh = _largest_true_rectangle(interior)
            if rw >= width * 0.35 and rh >= height * 0.30:
                inset_x = max(2, int(rw * 0.04))
                inset_y = max(2, int(rh * 0.05))
                return (x + rx + inset_x, y + ry + inset_y,
                        max(1, rw - inset_x * 2), max(1, rh - inset_y * 2))
    except Exception:
        pass

    inset_x = max(1, int(width * fallback_padding))
    inset_y = max(1, int(height * fallback_padding))
    return (x + inset_x, y + inset_y,
            max(1, width - inset_x * 2), max(1, height - inset_y * 2))


def _make_text_layout(text, font, max_width, alignment, line_spacing, Qt, QTextLayout, QTextOption, QPointF):
    """Build the wrapped Qt layout without inserting characters into Myanmar text."""

    layout = QTextLayout(text, font)
    option = QTextOption()
    option.setWrapMode(QTextOption.WrapMode.WordWrap)
    option.setAlignment({
        "left": Qt.AlignmentFlag.AlignLeft,
        "right": Qt.AlignmentFlag.AlignRight,
        "center": Qt.AlignmentFlag.AlignHCenter,
    }.get(alignment, Qt.AlignmentFlag.AlignHCenter))
    layout.setTextOption(option)
    y = 0.0
    widest = 0.0
    line_count = 0
    layout.beginLayout()
    while True:
        line = layout.createLine()
        if not line.isValid():
            break
        line.setLineWidth(max(1.0, float(max_width)))
        line.setPosition(QPointF(0.0, y))
        widest = max(widest, float(line.naturalTextWidth()))
        y += float(line.height()) * max(0.75, min(1.8, float(line_spacing)))
        line_count += 1
    layout.endLayout()
    return layout, y, widest, line_count


def render_page(image_path: str, regions: list[dict], output_path: str,
                font_family: str = "Noto Sans Myanmar", style: str = "original_bubble",
                font_size: int = 42, text_color: str = "#171717",
                outline_color: str = "#ffffff", alignment: str = "center",
                padding_ratio: float = 0.12, line_spacing: float = 1.0,
                outline_width: int = 2) -> dict[str, Any]:
    source = Path(image_path)
    if not source.is_file():
        raise ValueError("typeset stage requires a valid cleaned image_path")

    try:
        from PIL import Image
        from PySide6.QtCore import QPointF, QRectF, Qt
        from PySide6.QtGui import (
            QColor, QFont, QFontDatabase, QImage, QPainter, QPen, QTextLayout, QTextOption,
        )
    except ImportError as exc:
        raise RuntimeError(
            "Myanmar text rendering requires the Qt text engine. "
            "Run: python -m backend.repair_local_env"
        ) from exc

    initialize_text_renderer()
    # First use Windows/Qt's installed system font database. This handles
    # per-user installs and variable-font filenames that do not match a
    # hard-coded .ttf filename.
    installed = _installed_family(font_family, QFontDatabase())
    font_file = _font_path(font_family)
    if installed:
        family_name = installed
        font_source = "Windows installed font"
    elif font_file:
        font_id = QFontDatabase.addApplicationFont(font_file)
        if font_id < 0:
            raise RuntimeError(f"Could not load font file: {font_file}")
        families = QFontDatabase.applicationFontFamilies(font_id)
        if not families:
            raise RuntimeError(f"Could not read the font family from: {font_file}")
        family_name = families[0]
        font_source = font_file
    else:
        raise RuntimeError(
            f"{font_family} font was not found in Qt's installed font list or Windows font folders. "
            "Check that Windows Settings > Personalization > Fonts shows this font, then restart Comic Translator."
        )

    with Image.open(source) as opened:
        rgb = opened.convert("RGB")
        width, height = rgb.size
        raw = rgb.tobytes()
    qimage = QImage(raw, width, height, width * 3, QImage.Format.Format_RGB888).copy()
    painter = QPainter(qimage)
    painter.setRenderHint(QPainter.RenderHint.TextAntialiasing, True)
    painter.setRenderHint(QPainter.RenderHint.Antialiasing, True)

    rendered = 0

    # Accept grouped balloon regions; combine legacy line-level translations by bubble_id.
    grouped: dict[str, dict] = {}
    for index, item in enumerate(sorted(regions, key=lambda r: int(r.get("reading_order", 0)))):
        text = str(item.get("translated_text", item.get("translation", ""))).strip()
        if not text:
            continue
        group_id = str(item.get("bubble_id") or item.get("id") or f"region-{index}")
        if group_id not in grouped:
            grouped[group_id] = dict(item)
            grouped[group_id]["translated_text"] = text
            # Manual Studio edits the live x/y/width/height fields. Prefer those
            # values over the original OCR bubble_* geometry so the rendered PNG
            # matches the user's final drag/resize adjustments.
            grouped[group_id]["x"] = int(item.get("x", item.get("bubble_x", 0)))
            grouped[group_id]["y"] = int(item.get("y", item.get("bubble_y", 0)))
            grouped[group_id]["width"] = int(item.get("width", item.get("bubble_width", 0)))
            grouped[group_id]["height"] = int(item.get("height", item.get("bubble_height", 0)))
        elif item.get("bubble_id"):
            grouped[group_id]["translated_text"] += " " + text

    if not grouped:
        painter.end()
        raise ValueError(
            "မြန်မာစာထည့်ရန် ဘာသာပြန်စာသား မရရှိပါ။ Translation output ထဲရှိ id နှင့် bubble_id ကို စစ်ဆေးပါ။"
        )

    for item in sorted(grouped.values(), key=lambda r: int(r.get("reading_order", 0))):
        text = str(item.get("translated_text", "")).strip()
        if not text:
            continue
        # Manual Studio geometry is preferred, but older/stale drafts can
        # contain empty or out-of-bounds x/y/width/height values. In that case
        # fall back to the original OCR bubble rectangle instead of silently
        # dropping every translated region during chapter-wide Save / Export.
        def valid_box(box):
            bx, by, bw, bh = box
            return (bw >= 4 and bh >= 4 and bx >= 0 and by >= 0
                    and bx + bw <= width and by + bh <= height)

        manual_box = (
            int(item.get("x") or 0), int(item.get("y") or 0),
            int(item.get("width") or 0), int(item.get("height") or 0),
        )
        original_box = (
            int(item.get("bubble_x") or 0), int(item.get("bubble_y") or 0),
            int(item.get("bubble_width") or 0), int(item.get("bubble_height") or 0),
        )
        if valid_box(manual_box):
            x, y, w, h = manual_box
        elif valid_box(original_box):
            x, y, w, h = original_box
        else:
            continue

        # Apply proportional inner margins independently on each axis. The old
        # min(width, height) margin left wide balloons too little side clearance.
        # Keep a visible safety gap from the balloon outline and irregular edges.
        ratio = max(0.10, min(0.25, float(padding_ratio)))
        inset_x = max(1, int(w * ratio)) if ratio else 0
        inset_y = max(1, int(h * ratio)) if ratio else 0
        safe_rect = _bubble_safe_text_rect(rgb, x, y, w, h, ratio)
        if not safe_rect:
            safe_rect = (x + inset_x, y + inset_y,
                         max(1, w - inset_x * 2), max(1, h - inset_y * 2))
        rect = QRectF(*safe_rect)

        # Manual Studio stores a uniform scale factor with each region.
        region_scale = max(0.15, min(8.0, float(item.get("font_scale", 1.0) or 1.0)))
        base_size = max(7, min(256, int(font_size * region_scale)))
        letter_spacing = (max(0.8, min(1.8, line_spacing)) - 1.0) * 2.0

        # Measure with QTextLayout itself, not QFontMetrics.boundingRect(rect,...).
        # The latter can report the supplied rectangle rather than the true wrapped
        # Myanmar line extents, causing oversized lettering to escape the bubble.
        # Binary search finds the largest font that fits both width and height.
        low, high = 7, base_size
        best_size = 7
        while low <= high:
            candidate_size = (low + high) // 2
            candidate_font = QFont(family_name)
            candidate_font.setPixelSize(candidate_size)
            candidate_font.setLetterSpacing(QFont.SpacingType.AbsoluteSpacing, letter_spacing)
            candidate_layout, candidate_height, candidate_width, _ = _make_text_layout(
                text, candidate_font, rect.width(), alignment, line_spacing,
                Qt, QTextLayout, QTextOption, QPointF
            )
            if candidate_width <= rect.width() + 0.5 and candidate_height <= rect.height() + 0.5:
                best_size = candidate_size
                low = candidate_size + 1
            else:
                high = candidate_size - 1

        chosen = QFont(family_name)
        chosen.setPixelSize(best_size)
        chosen.setLetterSpacing(QFont.SpacingType.AbsoluteSpacing, letter_spacing)
        text_layout, text_height, _, _ = _make_text_layout(
            text, chosen, rect.width(), alignment, line_spacing,
            Qt, QTextLayout, QTextOption, QPointF
        )
        # Vertically center the measured, wrapped Myanmar lines in the balloon.
        draw_y = rect.y() + max(0.0, (rect.height() - text_height) / 2.0)

        painter.setFont(chosen)
        if style == "professional" and outline_width > 0:
            painter.setPen(QPen(QColor(outline_color), max(0, min(8, outline_width))))
            for dx, dy in ((-1, 0), (1, 0), (0, -1), (0, 1),
                           (-1, -1), (1, 1), (-1, 1), (1, -1)):
                text_layout.draw(painter, QPointF(rect.x() + dx, draw_y + dy))
        painter.setPen(QPen(QColor(text_color)))
        text_layout.draw(painter, QPointF(rect.x(), draw_y))
        rendered += 1

    painter.end()
    if rendered == 0:
        raise ValueError(
            "ဘာသာပြန်စာသားရှိသော်လည်း ပုံပေါ်တွင် တစ်ခုမျှ မရေးဆွဲနိုင်ပါ။ Bubble coordinates နှင့် font ကို စစ်ဆေးပါ။"
        )
    target = Path(output_path)
    target.parent.mkdir(parents=True, exist_ok=True)
    if not qimage.save(str(target), "PNG"):
        raise RuntimeError(f"Could not save rendered page: {target}")

    return {
        "image_path": str(target),
        "rendered_regions": rendered,
        "font_family": family_name,
        "font_path": font_source,
        "raqm_available": False,
        "text_layout": "Qt HarfBuzz",
    }
