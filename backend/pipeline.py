from __future__ import annotations

import json
import os
import re
import sqlite3
import time
import uuid
from pathlib import Path
from typing import Any

import requests
from fastapi import APIRouter, File, HTTPException, UploadFile
from fastapi.responses import FileResponse
from pydantic import BaseModel, Field

from .storage import connect, get_data_dir

router = APIRouter(prefix="/api/v1", tags=["pipeline"])
STAGES = ["import", "extract", "translate", "extract_translate", "remove", "typeset", "layout", "export"]


class StageInput(BaseModel):
    input: dict[str, Any] = Field(default_factory=dict)
    output: dict[str, Any] | None = None
    manual: bool = False
    # Auto Run checkpoints generated results; manual edits still require explicit Save.
    persist: bool = False


class StageEdit(BaseModel):
    output: dict[str, Any]
    input: dict[str, Any] | None = None


def _ensure_table() -> None:
    with connect() as db:
        db.execute("""CREATE TABLE IF NOT EXISTS stage_runs (
            id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
            chapter_id TEXT, stage TEXT NOT NULL, status TEXT NOT NULL,
            input_json TEXT NOT NULL, output_json TEXT NOT NULL DEFAULT '{}',
            manual INTEGER NOT NULL DEFAULT 0, error TEXT NOT NULL DEFAULT '',
            created_at TEXT NOT NULL, updated_at TEXT NOT NULL)""")
        db.execute("CREATE INDEX IF NOT EXISTS idx_stage_project ON stage_runs(project_id, chapter_id, stage)")


def _project(project_id: str) -> dict:
    with connect() as db:
        row = db.execute("SELECT * FROM projects WHERE id=?", (project_id,)).fetchone()
    if not row:
        raise HTTPException(404, "Project not found")
    return dict(row)


def _ensure_chapter_records(project_id: str) -> None:
    """Backfill chapter records for projects created before chapter management existed."""
    now = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    with connect() as db:
        rows = db.execute(
            "SELECT DISTINCT chapter_id FROM stage_runs WHERE project_id=? AND chapter_id IS NOT NULL "
            "AND chapter_id NOT LIKE '%::page-%' GROUP BY chapter_id ORDER BY MIN(created_at)",
            (project_id,)
        ).fetchall()
        for index, row in enumerate(rows, 1):
            chapter_id = str(row["chapter_id"])
            db.execute(
                "INSERT OR IGNORE INTO chapters(id,project_id,chapter_number,title,created_at,updated_at) "
                "VALUES(?,?,?,?,?,?)",
                (chapter_id, project_id, str(index), chapter_id, now, now)
            )


@router.get("/projects/{project_id}/chapters")
def list_project_chapters(project_id: str):
    _ensure_table()
    _project(project_id)
    _ensure_chapter_records(project_id)
    with connect() as db:
        rows = db.execute(
            "SELECT id,chapter_number,title,status FROM chapters WHERE project_id=? "
            "ORDER BY CAST(chapter_number AS REAL), created_at",
            (project_id,)
        ).fetchall()
    return {"chapters": [dict(row) for row in rows]}


@router.post("/projects/{project_id}/chapters", status_code=201)
def create_project_chapter(project_id: str, payload: dict):
    _ensure_table()
    _project(project_id)
    _ensure_chapter_records(project_id)
    title = str(payload.get("title", "")).strip()
    if not title or len(title) > 160:
        raise HTTPException(422, "Chapter အမည်ကို စာလုံး ၁၆၀ အတွင်း ထည့်ပါ။")
    with connect() as db:
        if payload.get("chapter_number") not in (None, ""):
            number = str(payload.get("chapter_number")).strip()
            if not re.fullmatch(r"\d+(?:\.\d+)?", number):
                raise HTTPException(422, "Chapter နံပါတ်ကို 1, 2, 69 သို့မဟုတ် 69.5 ပုံစံ ထည့်ပါ။")
        else:
            row = db.execute(
                "SELECT chapter_number FROM chapters WHERE project_id=? "
                "ORDER BY CAST(chapter_number AS REAL) DESC LIMIT 1", (project_id,)
            ).fetchone()
            number = str(int(float(row["chapter_number"])) + 1) if row and str(row["chapter_number"]).replace(".", "", 1).isdigit() else "1"
        duplicate = db.execute(
            "SELECT 1 FROM chapters WHERE project_id=? AND chapter_number=?", (project_id, number)
        ).fetchone()
        if duplicate:
            raise HTTPException(409, f"Chapter {number} ရှိပြီးသားပါ။")
        chapter_id = str(uuid.uuid4())
        now = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
        db.execute(
            "INSERT INTO chapters(id,project_id,chapter_number,title,created_at,updated_at) "
            "VALUES(?,?,?,?,?,?)",
            (chapter_id, project_id, number, title, now, now)
        )
    return {"chapter": {"id": chapter_id, "chapter_number": number, "title": title, "status": "pending"}}


def _require_chapter(project_id: str, chapter_id: str | None) -> str:
    if not chapter_id:
        raise HTTPException(400, "အရင်ဆုံး Chapter တစ်ခုဖန်တီးပြီး ရွေးချယ်ပါ။")
    with connect() as db:
        row = db.execute(
            "SELECT id FROM chapters WHERE id=? AND project_id=?", (chapter_id, project_id)
        ).fetchone()
    if not row:
        raise HTTPException(404, "ရွေးထားသော Chapter မတွေ့ပါ။")
    return str(row["id"])


def _save(project_id: str, chapter_id: str | None, stage: str, status: str,
          input_data: dict, output_data: dict, manual: bool = False, error: str = "") -> dict:
    now = time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime()) + f".{time.time_ns() % 1_000_000_000:09d}Z"
    run_id = str(uuid.uuid4())
    with connect() as db:
        db.execute("""INSERT INTO stage_runs
          (id,project_id,chapter_id,stage,status,input_json,output_json,manual,error,created_at,updated_at)
          VALUES(?,?,?,?,?,?,?,?,?,?,?)""",
          (run_id, project_id, chapter_id, stage, status,
           json.dumps(input_data, ensure_ascii=False), json.dumps(output_data, ensure_ascii=False),
           int(manual), error, now, now))
    return {"id": run_id, "stage": stage, "status": status, "input": input_data,
            "output": output_data, "manual": manual, "error": error, "updated_at": now}


def _latest(project_id: str, chapter_id: str | None = None) -> list[dict]:
    with connect() as db:
        rows = db.execute("""SELECT s.* FROM stage_runs s
          JOIN (SELECT stage, MAX(created_at) AS newest FROM stage_runs
          WHERE project_id=? AND chapter_id IS ? GROUP BY stage) x
          ON s.stage=x.stage AND s.created_at=x.newest
          WHERE s.project_id=? AND s.chapter_id IS ? ORDER BY s.created_at""",
          (project_id, chapter_id, project_id, chapter_id)).fetchall()
    return [{"id": r["id"], "stage": r["stage"], "status": r["status"],
             "input": json.loads(r["input_json"]), "output": json.loads(r["output_json"]),
             "manual": bool(r["manual"]), "error": r["error"], "updated_at": r["updated_at"]}
            for r in rows]


def _filter_to_reader_text(regions: list[dict], image_path: str) -> tuple[list[dict], int]:
    """Keep reader-facing comic text; exclude lettering that is part of the artwork itself."""
    if not regions:
        return [], 0
    key = os.getenv("GEMINI_API_KEY", "").strip()
    if not key:
        raise ValueError("Set GEMINI_API_KEY to distinguish reader-facing text from artwork lettering.")
    grouped: dict[str, dict] = {}
    for index, region in enumerate(regions):
        bubble_id = str(region.get("bubble_id") or f"region-{index + 1}")
        if bubble_id not in grouped:
            grouped[bubble_id] = {"id": bubble_id, "text": str(region.get("text", "")).strip(),
                                  "region_indices": [index],
                                  "box": {"x": int(region.get("bubble_x", region.get("x", 0))),
                                          "y": int(region.get("bubble_y", region.get("y", 0))),
                                          "width": int(region.get("bubble_width", region.get("width", 0))),
                                          "height": int(region.get("bubble_height", region.get("height", 0)))}}
        else:
            grouped[bubble_id]["text"] += "\\n" + str(region.get("text", "")).strip()
            grouped[bubble_id]["region_indices"].append(index)
    prompt = (
        "Inspect the supplied comic page image and every OCR candidate group with its bounding box. "
        "The goal is to extract ALL text intended for the reader to read and understand, not just speech balloons. "
        "KEEP: every readable text inside speech balloons and thought balloons; narration; internal monologue; "
        "rectangular narration/caption boxes; chapter/story text; and readable English (or other story-language) "
        "text presented in a distinct reader-facing box or panel, plus any other legible English story/message text outside a balloon even when it has no surrounding box. Keep such English when it communicates story information to the reader; do not keep it when it is merely decorative lettering or a sound effect. This INCLUDES a system/status window when it is "
        "visually presented as a separate message box/panel for the reader, even if it contains game-like stats. "
        "EXCLUDE ONLY lettering that is part of the illustration/artwork itself rather than a reader-facing text "
        "element: decorative sound effects/onomatopoeia drawn directly into the art (including Korean/Chinese/Japanese "
        "SFX), impact marks/letters, decorative floating words, logos, watermarks, page numbers, signatures, "
        "background signs or environmental lettering, and status/UI graphics or labels baked directly into the "
        "artwork as part of the scene design rather than placed in a distinct reader-facing message box. "
        "IMPORTANT distinction: a colorful status window integrated into the illustration as an artwork element "
        "is excluded; a separate framed status/message box deliberately laid out for the reader is included. "
        "Do NOT exclude narration or caption boxes merely because they are outside speech balloons. "
        "Do NOT exclude English story text merely because it is outside a speech balloon. "
        "Do NOT decide based on language alone. Use visual layout, borders, typography, and story presentation. "
        "If uncertain whether a candidate is decorative artwork lettering or reader-facing story text, prefer KEEP "
        "when it is in a clear text box/panel; prefer EXCLUDE only when it is clearly integrated decorative artwork. "
        "Return ONLY JSON {keep_bubble_ids:[...]} using exact candidate ids; do not rewrite or translate any text.\\n"
        "OCR candidates with coordinates:\\n" + json.dumps(list(grouped.values()), ensure_ascii=False)
    )
    result, _, _ = _gemini_call(key, [{"text": prompt}] + _image_part(image_path), 0.0)
    keep_ids = result.get("keep_bubble_ids", [])
    if not isinstance(keep_ids, list):
        raise RuntimeError("Reader-facing text visual filter returned an invalid result.")
    keep = {str(value) for value in keep_ids}
    filtered = [dict(region) for region in regions
                if str(region.get("bubble_id", "")) in keep]
    for index, region in enumerate(filtered):
        region["index"] = index
        region["kind"] = "speech"
    return filtered, len(regions) - len(filtered)


def _ocr_extract(data: dict, project: dict) -> dict:
    image_path = Path(str(data.get("image_path", ""))).expanduser()
    if not image_path.is_file():
        raise ValueError("extract stage requires a valid image_path")
    try:
        import cv2
    except ImportError as exc:
        raise RuntimeError("OpenCV is not installed. Install backend/requirements-ocr-cpu.txt first.") from exc
    image = cv2.imread(str(image_path), cv2.IMREAD_COLOR)
    if image is None:
        raise ValueError("Could not read the image for OCR.")
    from .ocr import model_label, recognize_image
    language = data.get("language") or project.get("source_language") or "English"
    detected_regions = recognize_image(image, language=language)
    regions, excluded_count = _filter_to_reader_text(detected_regions, str(image_path))
    return {
        "model": model_label(language),
        "image_path": str(image_path),
        "width": int(image.shape[1]),
        "height": int(image.shape[0]),
        "regions": regions,
        "count": len(regions),
        "excluded_non_bubble_count": excluded_count,
        "note": "Reader-facing dialogue, narration, captions and separate text panels are retained; decorative artwork lettering and embedded sound effects are excluded."
    }

def _ocr_extract_local(data: dict, project: dict) -> dict:
    """Run OCR only. Chapter Auto Batch deliberately makes no Gemini call during this phase."""
    image_path = Path(str(data.get("image_path", ""))).expanduser()
    if not image_path.is_file():
        raise ValueError("extract stage requires a valid image_path")
    try:
        import cv2
    except ImportError as exc:
        raise RuntimeError("OpenCV is not installed. Install backend/requirements-ocr-cpu.txt first.") from exc
    image = cv2.imread(str(image_path), cv2.IMREAD_COLOR)
    if image is None:
        raise ValueError("Could not read the image for OCR.")
    from .ocr import model_label, recognize_image
    language = data.get("language") or project.get("source_language") or "English"
    regions = recognize_image(image, language=language)
    normalized = []
    for index, raw in enumerate(regions):
        region = dict(raw)
        region["id"] = str(region.get("id") or index + 1)
        region["bubble_id"] = str(region.get("bubble_id") or region["id"])
        region["text"] = str(region.get("text") or "").strip()
        region["index"] = index
        normalized.append(region)
    return {
        "model": model_label(language), "image_path": str(image_path),
        "width": int(image.shape[1]), "height": int(image.shape[0]),
        "regions": normalized, "count": len(normalized),
        "excluded_non_bubble_count": 0,
        "note": "Local OCR only; no Gemini request was made during chapter OCR."
    }


def _is_myanmar_text(value: str) -> bool:
    text_value = str(value or "").strip()
    if not text_value:
        return False
    # Permit Myanmar Unicode, whitespace, digits and ordinary punctuation only.
    return bool(re.search(r"[\u1000-\u109F]", text_value)) and not bool(
        re.search(r"[^\u1000-\u109F\uAA60-\uAA7F\uA9E0-\uA9FF\u200C\u200D\s\d၊။!?…“”‘’()\[\]{}<>«»\"'/:;,.+_–—-]", text_value)
    )


def _ensure_glossary_table() -> None:
    with connect() as db:
        db.execute("""CREATE TABLE IF NOT EXISTS project_glossary (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
            source_name TEXT NOT NULL COLLATE NOCASE,
            target_name TEXT NOT NULL,
            entity_type TEXT NOT NULL DEFAULT 'character',
            aliases_json TEXT NOT NULL DEFAULT '[]',
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            UNIQUE(project_id, source_name)
        )""")
        db.execute("CREATE INDEX IF NOT EXISTS idx_glossary_project ON project_glossary(project_id)")


def _load_glossary(project_id: str) -> list[dict]:
    _ensure_glossary_table()
    with connect() as db:
        rows = db.execute(
            "SELECT source_name,target_name,entity_type,aliases_json FROM project_glossary "
            "WHERE project_id=? ORDER BY source_name COLLATE NOCASE", (project_id,)
        ).fetchall()
    return [{"source": row["source_name"], "target": row["target_name"],
             "type": row["entity_type"],
             "aliases": [str(value).strip() for value in json.loads(row["aliases_json"] or "[]")
                         if _is_myanmar_text(str(value))]}
            for row in rows if _is_myanmar_text(row["target_name"])]


def _save_glossary(project_id: str, entries: list[dict]) -> list[dict]:
    _ensure_glossary_table()
    now = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    with connect() as db:
        for entry in entries:
            source_name = str(entry.get("source", "")).strip()
            target_name = str(entry.get("target", "")).strip()
            if not source_name or not target_name or len(source_name) > 120 or len(target_name) > 120:
                continue
            aliases = entry.get("aliases", [])
            if not isinstance(aliases, list):
                aliases = []
            aliases = [str(x).strip() for x in aliases if _is_myanmar_text(str(x))][:12]
            if not _is_myanmar_text(target_name):
                continue
            existing = db.execute(
                "SELECT target_name,entity_type,aliases_json FROM project_glossary "
                "WHERE project_id=? AND source_name=?",
                (project_id, source_name)
            ).fetchone()
            # Once a name has been established, later chapters cannot silently rename it.
            if existing:
                # Keep a valid Myanmar spelling locked; repair legacy foreign-script targets
                # when a new valid Myanmar rendering is supplied.
                if _is_myanmar_text(existing["target_name"]):
                    target_name = existing["target_name"]
                entity_type = existing["entity_type"]
                try:
                    old_aliases = json.loads(existing["aliases_json"] or "[]")
                except (TypeError, json.JSONDecodeError):
                    old_aliases = []
                old_aliases = [str(value).strip() for value in old_aliases if _is_myanmar_text(str(value))]
                aliases = list(dict.fromkeys(old_aliases + aliases))
            else:
                entity_type = str(entry.get("type", "character"))[:40] or "character"
            db.execute("""INSERT INTO project_glossary
                (project_id,source_name,target_name,entity_type,aliases_json,created_at,updated_at)
                VALUES(?,?,?,?,?,?,?)
                ON CONFLICT(project_id,source_name) DO UPDATE SET
                  target_name=excluded.target_name, aliases_json=excluded.aliases_json, updated_at=excluded.updated_at""",
                (project_id, source_name, target_name, entity_type,
                 json.dumps(aliases, ensure_ascii=False), now, now))
    return _load_glossary(project_id)


def _ensure_story_profile_table() -> None:
    with connect() as db:
        db.execute("""CREATE TABLE IF NOT EXISTS project_story_profiles (
            project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
            profile_json TEXT NOT NULL, model TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL
        )""")


def _load_story_profile(project_id: str) -> dict:
    _ensure_story_profile_table()
    with connect() as db:
        row = db.execute("SELECT profile_json FROM project_story_profiles WHERE project_id=?",
                         (project_id,)).fetchone()
    if not row:
        return {}
    try:
        value = json.loads(row["profile_json"])
        return value if isinstance(value, dict) else {}
    except (TypeError, json.JSONDecodeError):
        return {}


def _save_story_profile(project_id: str, profile: dict, model: str) -> None:
    _ensure_story_profile_table()
    now = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    with connect() as db:
        db.execute("""INSERT INTO project_story_profiles(project_id,profile_json,model,updated_at)
            VALUES(?,?,?,?) ON CONFLICT(project_id) DO UPDATE SET
            profile_json=excluded.profile_json, model=excluded.model, updated_at=excluded.updated_at""",
            (project_id, json.dumps(profile, ensure_ascii=False), model, now))


def _build_story_profile(project_id: str, project: dict, pages: list[dict]) -> dict:
    existing = _load_story_profile(project_id)
    if existing:
        return {"profile": existing, "already_analyzed": True}
    key = os.getenv("GEMINI_API_KEY", "").strip()
    if not key:
        raise ValueError("Set GEMINI_API_KEY before AI book analysis.")
    from .ocr import recognize_image
    samples, image_parts = [], []
    sample_indexes = sorted(set([0, 1, 2, len(pages) // 2, len(pages) - 1]))
    for sample_index in sample_indexes:
        if sample_index < 0 or sample_index >= len(pages):
            continue
        page = pages[sample_index]
        path = Path(str(page.get("image_path", "")))
        if not path.is_file():
            continue
        try:
            import cv2
            image = cv2.imread(str(path))
            if image is not None:
                regions = recognize_image(image, language=project.get("source_language", "English"))
                samples.append({"page": page.get("index", len(samples) + 1),
                                "dialogue": [str(x.get("text", "")) for x in regions[:35]]})
        except Exception:
            samples.append({"page": page.get("index", len(samples) + 1), "dialogue": []})
        image_parts.extend(_image_part(str(path)))
    if not image_parts:
        raise ValueError("No readable comic pages are available for book analysis.")
    prompt = (
        "You are a senior comic series editor and localization continuity analyst. Analyze these representative sample pages "
        "as one ongoing book. Infer only evidence-supported details; mark uncertain details unknown. Return JSON "
        "with genre, premise, world_setting, tone, narration_style, dialogue_style, humor_style, "
        "character_relationships (array), character_voice_notes (array of {name,voice,relationship}), "
        "terminology_rules (array), continuity_notes (array), translation_do_and_dont (array). "
        "Focus on how future Myanmar dialogue should sound consistently. Do not invent plot facts.\n"
        "Project: " + str(project.get("name", "")) + "\nOCR samples: " +
        json.dumps(samples, ensure_ascii=False)
    )
    profile, model, _ = _gemini_call(key, [{"text": prompt}] + image_parts, 0.15)
    if not isinstance(profile, dict):
        raise RuntimeError("AI book analysis returned an invalid profile.")
    _save_story_profile(project_id, profile, model)
    return {"profile": profile, "model": model, "already_analyzed": False}


def _gemini_call(key: str, parts: list[dict], temperature: float = 0.2) -> tuple[dict, str, bool]:
    models = [
        "gemini-2.5-flash-lite",
        "gemini-3-flash-preview",
        "gemini-3.1-flash-lite",
        "gemini-3.6-flash",
        "gemini-3.5-flash-lite",
        "gemini-3.8-flash",
        "gemini-4-hydrogen",
    ]
    attempts = []
    for model_index, model in enumerate(models):
        # Give each model one immediate retry after a short wait before moving on.
        for attempt_number in range(1, 3):
            try:
                response = requests.post(
                    f"https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent",
                    headers={"x-goog-api-key": key, "Content-Type": "application/json"},
                    json={"contents": [{"parts": parts}],
                          "generationConfig": {"responseMimeType": "application/json", "temperature": temperature}},
                    timeout=120)
                if response.ok:
                    body = response.json()
                    text_value = body["candidates"][0]["content"]["parts"][0]["text"]
                    return json.loads(text_value), model, model_index != 0
                detail = response.text[:1000]
                attempts.append({
                    "model": model,
                    "attempt": attempt_number,
                    "status": response.status_code,
                    "detail": detail,
                })
            except Exception as exc:
                attempts.append({
                    "model": model,
                    "attempt": attempt_number,
                    "error": f"{type(exc).__name__}: {str(exc)[:1000]}",
                })

            if attempt_number == 1:
                time.sleep(2)

    raise RuntimeError(
        "All Gemini models failed after two attempts each: "
        + json.dumps(attempts, ensure_ascii=False)
    )


def _image_part(image_path: str) -> list[dict]:
    path = Path(image_path).expanduser()
    if not path.is_file():
        return []
    try:
        from PIL import Image
        from io import BytesIO
        import base64
        with Image.open(path) as source:
            image = source.convert("RGB")
            image.thumbnail((1600, 1600))
            buffer = BytesIO()
            image.save(buffer, format="JPEG", quality=82, optimize=True)
            raw = buffer.getvalue()
        return [{"inline_data": {"mime_type": "image/jpeg",
                                 "data": base64.b64encode(raw).decode("ascii")}}]
    except Exception:
        return []


def _name_lock_violations(items: list[dict], translations: list[dict], glossary: list[dict]) -> list[dict]:
    source_by_id = {str(item.get("id", index + 1)): str(item.get("text", ""))
                    for index, item in enumerate(items)}
    translated_by_id = {str(item.get("id", "")): str(item.get("text", ""))
                        for item in translations}
    violations = []
    for entry in glossary:
        source_name = str(entry.get("source", ""))
        target_name = str(entry.get("target", ""))
        aliases = [source_name] + list(entry.get("aliases", []))
        for region_id, source_text in source_by_id.items():
            if any(alias and re.search(r"(?<!\w)" + re.escape(alias) + r"(?!\w)", source_text, re.I)
                   for alias in aliases):
                translated_text = translated_by_id.get(region_id, "")
                if target_name and target_name not in translated_text:
                    violations.append({"id": region_id, "source": source_name,
                                       "required_target": target_name})
    return violations


def _group_regions_for_translation(regions: list[dict]) -> list[dict]:
    grouped: dict[str, dict] = {}
    for index, region in enumerate(regions):
        bubble_id = str(region.get("bubble_id") or f"region-{region.get('id', index + 1)}")
        if bubble_id not in grouped:
            grouped[bubble_id] = {
                "id": bubble_id,
                "bubble_id": bubble_id,
                "text": str(region.get("text", "")).strip(),
                "x": int(region.get("bubble_x", region.get("x", 0))),
                "y": int(region.get("bubble_y", region.get("y", 0))),
                "width": int(region.get("bubble_width", region.get("width", 0))),
                "height": int(region.get("bubble_height", region.get("height", 0))),
                "reading_order": int(region.get("reading_order", index + 1)),
                "page_index": int(region.get("page_index", 0)),
                "page_number": int(region.get("page_number", 0)),
                "kind": str(region.get("kind", "speech")),
            }
        else:
            line = str(region.get("text", "")).strip()
            if line:
                grouped[bubble_id]["text"] = (grouped[bubble_id]["text"] + "\n" + line).strip()
    return sorted(grouped.values(), key=lambda item: item["reading_order"])


def _gemini_translate(data: dict, project: dict) -> dict:
    key = os.getenv("GEMINI_API_KEY", "").strip()
    if not key:
        raise ValueError("Set GEMINI_API_KEY in the local environment before translation")
    raw_regions = data.get("regions")
    if not isinstance(raw_regions, list) or not raw_regions:
        raise ValueError("translate stage requires a non-empty regions array")
    items = _group_regions_for_translation(raw_regions)
    source = project["source_language"]
    target = project["target_language"]
    project_id = project["id"]
    # The original page image is part of translation context for speaker identity,
    # character gender, relationships, and pronoun choice.
    image_path = str(data.get("image_path", "")).strip()
    image_parts = _image_part(image_path) if image_path else []
    if not image_parts:
        raise ValueError("translate stage requires the original page image so visual dialogue context can be used.")
    existing_glossary = _load_glossary(project_id)
    story_profile = _load_story_profile(project_id)

    # Build/update the project glossary from OCR dialogue only.
    glossary_prompt = (
        "You are a comic localization terminology editor. Analyze all retained reader-facing comic text in the supplied page image, including dialogue, narration and captions. "
        "Identify proper names and recurring named entities only: people, places, clans, organizations, titles "
        "when used as names, and named techniques/items. Do not add ordinary nouns or pronouns. "
        "For each entity return source (exact source spelling), target (natural consistent Myanmar-script rendering), "
        "type, and aliases (source spelling variants). If an existing glossary entry matches, preserve its target "
        "exactly. Do not create a second entry for the same entity. Return ONLY JSON: "
        '{"entries":[{"source":"...","target":"...","type":"character|place|group|title|other","aliases":[]}]}.\n'
        "Existing project glossary:\n" + json.dumps(existing_glossary, ensure_ascii=False) +
        "\nChapter dialogue:\n" + json.dumps(items, ensure_ascii=False)
    )
    glossary_result, glossary_model, glossary_fallback = _gemini_call(
        key, [{"text": glossary_prompt}] + image_parts, 0.1)
    discovered = glossary_result.get("entries", [])
    if not isinstance(discovered, list):
        discovered = []
    glossary = _save_glossary(project_id, discovered)
    glossary_text = json.dumps(glossary, ensure_ascii=False)

    # First pass: image-aware, name-locked translation guided by the saved story profile.
    translate_prompt = (
        "Translate all supplied reader-facing comic text from " + source + " to " + target + ". Inputs may be speech/thought balloons, narration, captions, or separate reader-facing system/status message boxes. "
        "Return ONLY JSON {translations:[{id,text,kind}], tone_summary:string}. Preserve every id exactly. "
        "Use the OCR source text, the saved book story profile, AND the supplied original page image. Use visual evidence to identify who is speaking, character appearance and gender presentation, speaker/listener relationships, emotions, and the correct Myanmar pronouns. Never guess when the image is ambiguous; use neutral/natural phrasing. "
        "Preserve each region type based on the image: dialogue, thought, narration, or caption/system-message text. Do not add decorative sound effects or artwork lettering that was not supplied as an OCR region. "
        "DIALOGUE MUST SOUND LIKE REAL SPOKEN MYANMAR, not a written essay, textbook, formal report or literal English translation. "
        "Use natural conversational word order and particles that fit the speaker and relationship. "
        "For dialogue, NEVER use 'သည်' or '၏' as sentence-final endings. Prefer natural spoken endings such as "
        "'တယ်', 'ပါတယ်', 'ဘူး', 'လား', 'နော်', 'ပေါ့', 'တော့', 'ကွာ', or no explicit ending when appropriate. "
        "Do not mechanically append any ending. Match the character's age, status, emotion and intimacy. "
        "Use 'သည်' and '၏' only for genuine narration/captions or when formal written style is truly appropriate. "
        "Never produce 'မည်၏'. Translate each whole balloon as one coherent utterance, not fragments. "
        "Preserve meaning, subtext, humor and emotion, but be concise enough to fit the visible balloon. "
        "Before returning, silently review every line as a Myanmar comic editor; rewrite anything that sounds unnatural aloud. "
        "NAME LOCK IS MANDATORY: every glossary source name must use its exact target spelling; never transliterate "
        "or vary a locked name. Read the glossary carefully before translating. "
        "Do not include source-language text unless it is a proper name required by glossary.\n"
        "BOOK STORY PROFILE — follow this continuity guide for voice, tone, relationships and terminology:\n" +
        json.dumps(story_profile, ensure_ascii=False) +
        "\nPROJECT GLOSSARY:\n" + glossary_text +
        "\nSOURCE BALLOONS:\n" + json.dumps(items, ensure_ascii=False)
    )
    translated_result, model, fallback_used = _gemini_call(
        key, [{"text": translate_prompt}] + image_parts, 0.25)
    translations = translated_result.get("translations", [])
    if not isinstance(translations, list):
        translations = []
    # Do not report a successful translation stage when the model returned
    # no usable Myanmar text; Auto Run must log this page as failed instead.
    if not any(str(entry.get("text") or entry.get("translated_text") or "").strip()
               for entry in translations if isinstance(entry, dict)):
        raise RuntimeError(
            "Gemini returned no translated text for this page. "
            f"Model: {model}. Check the Auto Run log and Gemini quota/API response."
        )
    violations = _name_lock_violations(items, translations, glossary)
    expected_ids = {str(item.get("id", index + 1)) for index, item in enumerate(items)}
    actual_ids = {str(item.get("id", "")) for item in translations}
    if expected_ids != actual_ids:
        violations.append({"reason": "missing_or_extra_region_ids",
                           "missing": sorted(expected_ids - actual_ids),
                           "extra": sorted(actual_ids - expected_ids)})

    neutral_used = False
    if violations:
        neutral_used = True
        neutral_prompt = (
            "NEUTRAL TRANSLATE RETRY. The previous translation failed name-lock validation. "
            "Translate the source balloons again from " + source + " to " + target + ". "
            "This is a strict correction pass, not a creative rewrite. Return ONLY JSON "
            "{translations:[{id,text,kind}],tone_summary:string}. Preserve all ids exactly. "
            "You MUST read and apply every glossary mapping exactly. Do not invent, alter, shorten, "
            "or re-transliterate any locked name. Copy the exact Myanmar target spelling wherever that "
            "source name or alias appears. Rewrite dialogue as natural spoken Myanmar; never end dialogue "
            "with 'သည်' or '၏'. Use conversational endings only where they sound natural. Keep narration "
            "and captions distinct. Preserve meaning, keep each balloon concise, and never end with 'မည်၏'. "
            "No explanations.\n"
            "LOCKED PROJECT GLOSSARY:\n" + glossary_text +
            "\nVALIDATION FAILURES TO CORRECT:\n" + json.dumps(violations, ensure_ascii=False) +
            "\nSOURCE BALLOONS:\n" + json.dumps(items, ensure_ascii=False)
        )
        retry_result, retry_model, retry_fallback = _gemini_call(
            key, [{"text": neutral_prompt}] + image_parts, 0.15)
        retry_translations = retry_result.get("translations", [])
        if isinstance(retry_translations, list):
            translations = retry_translations
            model = retry_model
            fallback_used = fallback_used or retry_fallback
        remaining = _name_lock_violations(items, translations, glossary)
        retry_ids = {str(item.get("id", "")) for item in translations}
        if expected_ids != retry_ids:
            remaining.append({"reason": "missing_or_extra_region_ids",
                              "missing": sorted(expected_ids - retry_ids),
                              "extra": sorted(retry_ids - expected_ids)})
        name_lock_valid = not remaining
    else:
        remaining = []
        name_lock_valid = True

    # A separate editor role polishes the finished translation while preserving meaning and locked names.
    raw_translations = translations
    editor_model = ""
    editor_fallback_used = False
    editor_error = ""
    if translations:
        editor_prompt = (
            "You are the final Myanmar-language comic editor, not the translator. Polish the completed Myanmar "
            "translations for naturalness, clarity, rhythm, character voice and concise balloon fit. Keep each id "
            "exactly. Preserve meaning, jokes, emotional subtext, relationships and all locked names exactly. "
            "Do not add facts, remove meaning or re-translate names. Dialogue must sound naturally spoken; avoid "
            "repetitive 'သည်' and '၏' endings in dialogue. Never use 'မည်၏'. Return ONLY JSON "
            "{translations:[{id,text,kind}]}. Leave already-good lines unchanged.\nBOOK PROFILE:\n" +
            json.dumps(story_profile, ensure_ascii=False) + "\nLOCKED GLOSSARY:\n" + glossary_text +
            "\nTRANSLATION TO EDIT:\n" + json.dumps(translations, ensure_ascii=False)
        )
        try:
            edited, editor_model, editor_fallback_used = _gemini_call(
                key, [{"text": editor_prompt}] + image_parts, 0.15)
            polished = edited.get("translations", [])
            if isinstance(polished, list):
                if {str(x.get("id", "")) for x in polished} == {str(x.get("id", "")) for x in translations}:
                    translations = polished
        except Exception as exc:
            # Keep the successful translation if the optional polish call is unavailable.
            editor_error = f"{type(exc).__name__}: {str(exc)[:500]}"

    return {
        "model": model,
        "fallback_used": fallback_used,
        "editor_role": "Myanmar comic editor",
        "editor_model": editor_model,
        "editor_fallback_used": editor_fallback_used,
        "editor_error": editor_error,
        "raw_translations": raw_translations,
        "story_profile_used": bool(story_profile),
        "glossary_model": glossary_model,
        "glossary_fallback_used": glossary_fallback,
        "glossary_count": len(glossary),
        "glossary": glossary,
        "name_lock_valid": name_lock_valid,
        "name_lock_retry_used": neutral_used,
        "name_lock_remaining_issues": remaining,
        "tone_summary": translated_result.get("tone_summary", ""),
        "translations": translations,
        "attempts": [],
    }


def _run_stage(stage: str, data: dict, project: dict) -> dict:
    if stage == "import":
        raise ValueError("Import files using the Import button; website fetching is disabled.")
    if stage == "extract":
        return _ocr_extract(data, project)
    if stage == "remove":
        from .image_inpainting import inpaint_with_model
        image_path = str(data.get("image_path", ""))
        output_path = str(data.get("output_path") or (
            get_data_dir() / "projects" / project["id"] / "cleaned" /
            (Path(image_path).stem + "-cleaned.png")
        ))
        return inpaint_with_model(
            image_path, data.get("regions", []), output_path,
            float(data.get("padding_ratio", 0.02)),
            str(data.get("model", "lama_manga")),
            str(data.get("removal_mode", "speech_text_only"))
        )
    if stage == "translate":
        return _gemini_translate(data, project)
    if stage == "typeset":
        from .typesetting import render_page
        output_path = str(data.get("output_path") or (
            get_data_dir() / "projects" / project["id"] / "rendered" /
            (Path(str(data.get("image_path", ""))).stem + "-mm.png")
        ))
        return render_page(
            str(data.get("image_path", "")), data.get("regions", []), output_path,
            font_family=str(data.get("font_family") or project.get("font_family") or "Noto Sans Myanmar"),
            style=str(data.get("style") or project.get("typesetting_style") or "original_bubble"),
            font_size=int(data.get("font_size", 42)),
            text_color=str(data.get("text_color", "#171717")),
            outline_color=str(data.get("outline_color", "#ffffff")),
            alignment=str(data.get("alignment", "center")),
            padding_ratio=float(data.get("padding_ratio", 0.07)),
            line_spacing=float(data.get("line_spacing", 1.0)),
            outline_width=int(data.get("outline_width", 2)),
        )
    if stage == "layout":
        from .typesetting import render_page
        output_path = str(data.get("output_path") or (
            get_data_dir() / "projects" / project["id"] / "rendered" /
            (Path(str(data.get("image_path", ""))).stem + "-free-layout.png")
        ))
        # This final canvas intentionally treats every text rectangle as free geometry.
        # It renders onto the clean background and never substitutes OCR bubble coordinates.
        return render_page(
            str(data.get("image_path", "")), data.get("regions", []), output_path,
            font_family=str(data.get("font_family") or project.get("font_family") or "Noto Sans Myanmar"),
            style="professional", font_size=int(data.get("font_size", 42)),
            text_color=str(data.get("text_color", "#171717")),
            outline_color=str(data.get("outline_color", "#ffffff")),
            alignment=str(data.get("alignment", "center")),
            padding_ratio=0.0, line_spacing=float(data.get("line_spacing", 1.0)),
            outline_width=int(data.get("outline_width", 2)),
        )
    if stage == "export":
        from .exporting import export_chapter
        output_format = str(data.get("format", "zip")).lower()
        if output_format not in {"epub", "zip", "cbz", "pdf", "webp"}:
            raise ValueError("Export format must be EPUB, CBZ, ZIP, PDF or WEBP.")
        extension = {"epub": ".epub", "zip": ".zip", "cbz": ".cbz", "pdf": ".pdf", "webp": ".zip"}[output_format]
        output_path = str(data.get("output_path") or (
            get_data_dir() / "projects" / project["id"] / "exports" /
            ("chapter-" + re.sub(r"[^0-9A-Za-z_-]", "_", str(data.get("chapter_number", "1"))) + extension)
        ))
        return export_chapter(data.get("pages", []), output_path,
                              str(data.get("title", "Comic Chapter")), output_format)
    raise ValueError("Unknown pipeline stage")


@router.post("/projects/{project_id}/chapters/{chapter_id}/auto-batch")
def run_chapter_auto_batch(project_id: str, chapter_id: str):
    """OCR every page first, then exactly one chapter-wide glossary stage and one translation stage."""
    _ensure_table()
    project = _project(project_id)
    chapter_id = _require_chapter(project_id, chapter_id)
    imported = next((item for item in _latest(project_id, chapter_id) if item["stage"] == "import"), None)
    pages = (imported or {}).get("output", {}).get("pages", [])
    if not pages:
        raise HTTPException(400, "ဒီ Chapter ထဲမှာ Import လုပ်ထားတဲ့ ပုံမရှိသေးပါ။")
    key = os.getenv("GEMINI_API_KEY", "").strip()
    if not key:
        raise HTTPException(422, "GEMINI_API_KEY မသတ်မှတ်ရသေးပါ။")

    page_data = []
    chapter_items = []
    # Phase 1: local OCR across every page. No Gemini calls are made in this loop.
    ocr_failed_pages = []
    for page_index, page in enumerate(pages):
        page_id = chapter_id + "::page-" + str(page_index + 1).zfill(5)
        source_path = str(page.get("image_path", "")).strip()
        try:
            extracted = _ocr_extract_local({"image_path": source_path}, project)
            prefix = "p" + str(page_index + 1) + "::"
            for region in extracted["regions"]:
                original_bubble_id = str(region.get("bubble_id") or region.get("id"))
                region["source_bubble_id"] = original_bubble_id
                region["bubble_id"] = prefix + original_bubble_id
                region["id"] = prefix + str(region.get("id") or uuid.uuid4().hex[:8])
                region["page_index"] = page_index
                region["page_number"] = page_index + 1
            _save(project_id, page_id, "extract", "completed",
                  {"image_path": source_path, "chapter_batch": True}, extracted)
            page_data.append({"page_index": page_index, "page_id": page_id,
                              "page": page, "extract": extracted})
            chapter_items.extend(_group_regions_for_translation(extracted["regions"]))
        except Exception as exc:
            error_text = f"{type(exc).__name__}: {str(exc)[:1000]}"
            ocr_failed_pages.append({"page": page_index + 1, "error": error_text})
            _save(project_id, page_id, "extract", "failed",
                  {"image_path": source_path, "chapter_batch": True}, {}, error=error_text)
            page_data.append({"page_index": page_index, "page_id": page_id,
                              "page": page, "extract": None, "error": error_text})

    if not chapter_items:
        detail = "Chapter တစ်ခုလုံးမှာ OCR ဖတ်လို့ရတဲ့ စာသား မတွေ့ပါ။"
        if ocr_failed_pages:
            detail += " OCR error pages: " + json.dumps(ocr_failed_pages, ensure_ascii=False)
        raise HTTPException(422, detail)

    source = str(project.get("source_language", "English"))
    target = str(project.get("target_language", "Myanmar"))
    existing_glossary = _load_glossary(project_id)
    chapter_text = [
        {"id": item["id"], "page": int(item.get("page_number", 0)),
         "text": item.get("text", ""), "kind": item.get("kind", "speech"),
         "reading_order": item.get("reading_order", 0)}
        for item in chapter_items
    ]

    # Phase 2: one logical chapter-wide glossary request.
    glossary_prompt = (
        "You are a comic localization terminology editor. From the complete OCR text of this chapter, "
        "identify proper names and recurring named entities only: people, places, clans, organizations, "
        "named titles, techniques and items. Do not add ordinary nouns. Return ONLY JSON "
        '{"entries":[{"source":"original spelling","target":"မြန်မာစာဖြင့်သာ","type":"character|place|group|title|other","aliases":[]}]} . '
        "The source field may preserve the original source-language spelling. The target and every alias MUST "
        "contain Myanmar-script text only; never put English, Chinese, Japanese, Korean, or any other language "
        "in target or aliases. If you cannot confidently provide a Myanmar rendering, omit that entry. "
        "Preserve existing glossary target spellings exactly and do not duplicate entities.\n"
        "EXISTING PROJECT GLOSSARY:\n" + json.dumps(existing_glossary, ensure_ascii=False) +
        "\nALL OCR TEXT FROM THIS CHAPTER:\n" + json.dumps(chapter_text, ensure_ascii=False)
    )
    glossary_result, glossary_model, glossary_fallback = _gemini_call(
        key, [{"text": glossary_prompt}], 0.1)
    discovered = glossary_result.get("entries", [])
    if not isinstance(discovered, list):
        discovered = []
    glossary = _save_glossary(project_id, discovered)
    glossary_text = json.dumps(glossary, ensure_ascii=False)

    # Phase 3: one logical translation request for every OCR bubble in this chapter.
    story_profile = _load_story_profile(project_id)
    translate_prompt = (
        "Translate every supplied comic text item from " + source + " to " + target + ". "
        "Return ONLY JSON {translations:[{id,text,kind}],tone_summary:string}. "
        "Preserve every supplied id exactly once; do not omit, duplicate, reorder or invent ids. "
        "Use the page number and reading order as context. Apply the complete project glossary exactly; "
        "never vary a locked name. The source OCR text is grouped by bubble, so translate each item as one coherent utterance. "
        "Use visual-neutral phrasing where the speaker is unknown; do not invent gender or speaker identity. "
        "DIALOGUE MUST SOUND LIKE REAL SPOKEN MYANMAR. Avoid written-essay style. Do not use 'သည်' or '၏' "
        "as dialogue sentence endings; use natural conversational endings such as 'တယ်', 'ပါတယ်', 'ဘူး', "
        "'လား', 'နော်', 'ပေါ့' where appropriate. Use formal written endings only for narration/captions. "
        "Never write 'မည်၏'. Keep each line concise enough for its bubble. "
        "Do not include source-language text except source names that have no Myanmar glossary mapping.\n"
        "BOOK STORY PROFILE:\n" + json.dumps(story_profile, ensure_ascii=False) +
        "\nLOCKED PROJECT GLOSSARY:\n" + glossary_text +
        "\nALL CHAPTER TEXT:\n" + json.dumps(chapter_text, ensure_ascii=False)
    )
    translation_parts = [{"text": translate_prompt}]
    # Preserve visual context for speaker identity, gender presentation and pronouns.
    # All chapter page images travel with the single chapter-wide translation request.
    for item in page_data:
        if item.get("extract"):
            translation_parts.append({"text": "ORIGINAL COMIC PAGE " + str(item["page_index"] + 1)})
            translation_parts.extend(_image_part(str(item["extract"].get("image_path", ""))))
    translated_result, translation_model, translation_fallback = _gemini_call(
        key, translation_parts, 0.25)
    translations = translated_result.get("translations", [])
    if not isinstance(translations, list):
        raise RuntimeError("Chapter translation returned an invalid translations array.")
    expected_ids = {str(item["id"]) for item in chapter_items}
    normalized = {}
    for entry in translations:
        if not isinstance(entry, dict):
            continue
        entry_id = str(entry.get("id", ""))
        text_value = str(entry.get("text") or entry.get("translated_text") or "").strip()
        if entry_id in expected_ids and text_value:
            normalized[entry_id] = {"id": entry_id, "text": text_value,
                                    "kind": str(entry.get("kind") or "speech")}
    missing = sorted(expected_ids - set(normalized))
    if missing:
        raise RuntimeError(
            "Chapter-wide translation မပြည့်စုံပါ။ မရသေးသော bubble ID " +
            ", ".join(missing[:20]) + (f" (+{len(missing)-20} ခု)" if len(missing) > 20 else "") +
            ". OCR ရလဒ်များကိုတော့ Page History ထဲမှာ သိမ်းထားပြီးပါပြီ။"
        )

    # Persist page-scoped translations with the exact OCR bubble IDs.
    for item in page_data:
        if not item.get("extract"):
            continue
        page_translations = [normalized[str(region["bubble_id"])] for region in item["extract"]["regions"]
                             if str(region.get("bubble_id", "")) in normalized]
        _save(project_id, item["page_id"], "translate", "completed",
              {"chapter_batch": True, "regions": item["extract"]["regions"]},
              {"model": translation_model, "fallback_used": translation_fallback,
               "translations": page_translations, "glossary": glossary,
               "glossary_model": glossary_model, "glossary_fallback_used": glossary_fallback,
               "tone_summary": translated_result.get("tone_summary", ""),
               "chapter_batch": True})

    return {
        "page_count": len(page_data),
        "ocr_failed_pages": ocr_failed_pages,
        "ocr_region_count": sum(item["extract"]["count"] for item in page_data if item.get("extract")),
        "translated_bubble_count": len(normalized),
        "glossary_count": len(glossary),
        "glossary_model": glossary_model,
        "glossary_fallback_used": glossary_fallback,
        "translation_model": translation_model,
        "translation_fallback_used": translation_fallback,
        "note": "OCR completed for the full chapter before one glossary request and one translation request."
    }


@router.post("/projects/{project_id}/analyze-book")
def analyze_book(project_id: str, chapter_id: str | None = None):
    _ensure_table()
    project = _project(project_id)
    imported = next((item for item in _latest(project_id, chapter_id) if item["stage"] == "import"), None)
    pages = (imported or {}).get("output", {}).get("pages", [])
    if not pages:
        raise HTTPException(400, "Import a comic book before AI book analysis.")
    try:
        return _build_story_profile(project_id, project, pages)
    except Exception as exc:
        raise HTTPException(422, detail=f"AI book analysis failed: {exc}") from exc


@router.post("/projects/{project_id}/import-epub")
async def import_epub(project_id: str, file: UploadFile = File(...), chapter_id: str | None = None):
    _ensure_table()
    project = _project(project_id)
    chapter_id = _require_chapter(project_id, chapter_id)
    filename = file.filename or "manga.epub"
    if Path(filename).suffix.lower() != ".epub":
        raise HTTPException(415, "Please choose an .epub file.")
    raw = await file.read(500 * 1024 * 1024 + 1)
    if len(raw) > 500 * 1024 * 1024:
        raise HTTPException(413, "EPUB file is larger than the 500 MB upload limit.")
    try:
        from .epub_import import extract_epub
        output = extract_epub(raw, Path(project["storage_path"]), filename)
        saved = _save(
            project_id, chapter_id, "import", "completed",
            {"source_type": "epub", "filename": Path(filename).name},
            output, False
        )
        return {"run": saved, "import": output}
    except ValueError as exc:
        raise HTTPException(422, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(500, detail=f"EPUB import failed: {exc}") from exc
    finally:
        await file.close()


@router.post("/projects/{project_id}/import-zip")
async def import_zip(project_id: str, file: UploadFile = File(...), chapter_id: str | None = None):
    _ensure_table()
    project = _project(project_id)
    chapter_id = _require_chapter(project_id, chapter_id)
    filename = file.filename or "comic.zip"
    if Path(filename).suffix.lower() not in {".zip", ".cbz"}:
        raise HTTPException(415, "Please choose a .cbz or .zip file.")
    raw = await file.read(500 * 1024 * 1024 + 1)
    try:
        if len(raw) > 500 * 1024 * 1024:
            raise ValueError("ZIP file is larger than the 500 MB upload limit.")
        from .file_import import extract_zip
        output = extract_zip(raw, Path(project["storage_path"]), filename)
        source_type = "cbz" if Path(filename).suffix.lower() == ".cbz" else "zip"
        output["source_type"] = source_type
        saved = _save(project_id, chapter_id, "import", "completed",
                      {"source_type": source_type, "filename": Path(filename).name}, output)
        return {"run": saved, "import": output}
    except ValueError as exc:
        raise HTTPException(422, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(500, detail=f"ZIP import failed: {exc}") from exc
    finally:
        await file.close()


@router.post("/projects/{project_id}/import-images")
async def import_manual_images(
    project_id: str,
    files: list[UploadFile] = File(...),
    chapter_id: str | None = None,
):
    _ensure_table()
    project = _project(project_id)
    chapter_id = _require_chapter(project_id, chapter_id)
    try:
        entries = []
        total = 0
        for upload in files:
            raw = await upload.read(100 * 1024 * 1024 + 1)
            total += len(raw)
            if total > 500 * 1024 * 1024:
                raise ValueError("Selected images exceed the 500 MB total upload limit.")
            entries.append((upload.filename or "page.png", raw))
        from .file_import import import_images
        output = import_images(entries, Path(project["storage_path"]))
        saved = _save(project_id, chapter_id, "import", "completed",
                      {"source_type": "images", "file_count": len(output["pages"])}, output)
        return {"run": saved, "import": output}
    except ValueError as exc:
        raise HTTPException(422, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(500, detail=f"Image import failed: {exc}") from exc
    finally:
        for upload in files:
            await upload.close()


@router.get("/projects/{project_id}/export-file")
def download_export(project_id: str, path: str):
    project = _project(project_id)
    root = (Path(project["storage_path"]) / "exports").resolve()
    candidate = Path(path).expanduser().resolve()
    try:
        candidate.relative_to(root)
    except ValueError:
        raise HTTPException(403, "Export path is outside this project.")
    if not candidate.is_file() or candidate.suffix.lower() not in {".epub", ".zip", ".cbz", ".pdf"}:
        raise HTTPException(404, "Export file not found.")
    return FileResponse(candidate, filename=candidate.name)


@router.get("/projects/{project_id}/pipeline")
def pipeline_state(project_id: str, chapter_id: str | None = None):
    _ensure_table()
    _project(project_id)
    latest = {item["stage"]: item for item in _latest(project_id, chapter_id)}
    return {"stages": [{"name": stage, "status": latest.get(stage, {}).get("status", "pending"),
                         "input": latest.get(stage, {}).get("input", {}),
                         "output": latest.get(stage, {}).get("output", {}),
                         "manual": latest.get(stage, {}).get("manual", False),
                         "error": latest.get(stage, {}).get("error", "")}
                        for stage in STAGES]}


@router.post("/projects/{project_id}/pipeline/{stage}/run")
def run_pipeline_stage(project_id: str, stage: str, payload: StageInput, chapter_id: str | None = None):
    _ensure_table()
    project = _project(project_id)
    if stage not in STAGES:
        raise HTTPException(404, "Unknown pipeline stage")
    try:
        stage_input = dict(payload.input)
        # Recover missing/stale image paths from this page's latest upstream
        # result, then from the original import record. This keeps a failed
        # manual attempt from blocking the rest of the page pipeline.
        if stage in {"remove", "typeset", "layout"}:
            candidate = Path(str(stage_input.get("image_path", ""))).expanduser()
            if not candidate.is_file():
                latest = {item["stage"]: item for item in _latest(project_id, chapter_id)}
                fallback = ""
                if stage == "remove":
                    fallback = str((latest.get("extract") or {}).get("output", {}).get("image_path", ""))
                else:
                    fallback = str((latest.get("remove") or {}).get("output", {}).get("image_path", "") or
                                   (latest.get("extract") or {}).get("output", {}).get("image_path", ""))
                if not Path(fallback).expanduser().is_file() and chapter_id:
                    match = re.match(r"^(.*)::page-(\d+)$", chapter_id)
                    if match:
                        base_id, page_number = match.group(1), int(match.group(2))
                        imported = next((item for item in _latest(project_id, base_id)
                                         if item["stage"] == "import"), None)
                        imported_pages = (imported or {}).get("output", {}).get("pages", [])
                        if 0 < page_number <= len(imported_pages):
                            fallback = str(imported_pages[page_number - 1].get("image_path", ""))
                if Path(fallback).expanduser().is_file():
                    stage_input["image_path"] = fallback
        # Keep generated files unique per chapter/page. Different chapters
        # commonly contain page-0001.jpg; a shared output filename let later
        # chapters overwrite earlier chapters' cleaned/rendered PNGs.
        if stage in {"remove", "typeset", "layout"} and chapter_id:
            image_stem = Path(str(stage_input.get("image_path", "page"))).stem or "page"
            safe_chapter = re.sub(r"[^A-Za-z0-9_-]+", "_", str(chapter_id)).strip("_") or "chapter"
            folder_name = "cleaned" if stage == "remove" else "rendered"
            suffix = "-cleaned.png" if stage == "remove" else ("-mm.png" if stage == "typeset" else "-free-layout.png")
            output_dir = get_data_dir() / "projects" / project["id"] / folder_name / safe_chapter
            output_dir.mkdir(parents=True, exist_ok=True)
            stage_input["output_path"] = str(output_dir / (image_stem + suffix))
        if stage == "translate" and not stage_input.get("image_path"):
            latest = {item["stage"]: item for item in _latest(project_id, chapter_id)}
            # Prefer the cleaned page for visual tone/context; fall back to OCR source.
            visual_path = str((latest.get("remove") or {}).get("output", {}).get("image_path", "") or
                              (latest.get("extract") or {}).get("output", {}).get("image_path", ""))
            if not Path(visual_path).expanduser().is_file() and chapter_id:
                match = re.match(r"^(.*)::page-(\d+)$", chapter_id)
                if match:
                    base_id, page_number = match.group(1), int(match.group(2))
                    imported = next((item for item in _latest(project_id, base_id)
                                     if item["stage"] == "import"), None)
                    imported_pages = (imported or {}).get("output", {}).get("pages", [])
                    if 0 < page_number <= len(imported_pages):
                        visual_path = str(imported_pages[page_number - 1].get("image_path", ""))
            if Path(visual_path).expanduser().is_file():
                stage_input["image_path"] = visual_path
        output = _run_stage(stage, stage_input, project)
        if payload.persist:
            # Save generated Auto Run checkpoints so pages can be reopened later.
            # Manual adjustments remain unsaved until the explicit Save action.
            run = _save(project_id, chapter_id, stage, "completed",
                        stage_input, output, manual=False)
        else:
            run = {"id": str(uuid.uuid4()), "stage": stage, "status": "completed",
                   "input": stage_input, "output": output, "manual": False, "error": ""}
        return {"run": run}
    except Exception as exc:
        raise HTTPException(422, detail=str(exc)) from exc


@router.put("/projects/{project_id}/pipeline/{stage}/output")
def edit_pipeline_output(project_id: str, stage: str, payload: StageEdit, chapter_id: str | None = None):
    _ensure_table()
    _project(project_id)
    if stage not in STAGES:
        raise HTTPException(404, "Unknown pipeline stage")
    previous = next((x for x in reversed(_latest(project_id, chapter_id)) if x["stage"] == stage), None)
    source_input = payload.input if payload.input is not None else (previous["input"] if previous else {})
    saved = _save(project_id, chapter_id, stage, "reviewed", source_input, payload.output, True)
    return {"run": saved, "message": "Manual output saved as the input source for the next stage."}
