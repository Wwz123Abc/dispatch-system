"""Export Markdown manuals and standard logic tables in docs/ to styled Word (.docx) files."""

from __future__ import annotations

import argparse
import datetime
import hashlib
import json
import os
import re
import sys
import zipfile
from pathlib import Path
from typing import List, Tuple

from docx import Document
from docx.enum.table import WD_TABLE_ALIGNMENT, WD_ALIGN_VERTICAL
from docx.enum.text import WD_ALIGN_PARAGRAPH
from docx.oxml import OxmlElement, parse_xml
from docx.oxml.ns import nsdecls, qn
from docx.shared import Cm, Pt, RGBColor


FONT_NAME = "微软雅黑"
COLOR_PRIMARY = RGBColor(0x1E, 0x3A, 0x8A)  # Indigo-900
COLOR_HEADING = RGBColor(0x0F, 0x17, 0x2A)  # Slate-900
COLOR_TEXT = RGBColor(0x1E, 0x29, 0x3B)     # Slate-800
COLOR_MUTED = RGBColor(0x64, 0x74, 0x8B)    # Slate-500
COLOR_CODE = RGBColor(0x33, 0x41, 0x55)     # Slate-700


def set_run_font(run, size_pt: float = 10.0, bold: bool = False, color: RGBColor = COLOR_TEXT, font_name: str = FONT_NAME):
    run.font.name = font_name
    run.font.size = Pt(size_pt)
    run.bold = bold
    run.font.color.rgb = color
    rPr = run._r.get_or_add_rPr()
    rFonts = rPr.find(qn("w:rFonts"))
    if rFonts is None:
        rFonts = OxmlElement("w:rFonts")
        rPr.insert(0, rFonts)
    rFonts.set(qn("w:ascii"), font_name)
    rFonts.set(qn("w:hAnsi"), font_name)
    rFonts.set(qn("w:eastAsia"), font_name)
    rFonts.set(qn("w:cs"), font_name)


def add_bottom_border(paragraph, color_hex: str = "1E3A8A", sz: str = "12"):
    pPr = paragraph._p.get_or_add_pPr()
    pBdr = parse_xml(
        f'<w:pBdr {nsdecls("w")}>'
        f'  <w:bottom w:val="single" w:sz="{sz}" w:space="4" w:color="{color_hex}"/>'
        f"</w:pBdr>"
    )
    pPr.append(pBdr)


def style_callout(paragraph, bg_hex: str = "EEF2FF", border_hex: str = "4F46E5"):
    pPr = paragraph._p.get_or_add_pPr()
    shd = parse_xml(f'<w:shd {nsdecls("w")} w:fill="{bg_hex}"/>')
    pBdr = parse_xml(
        f'<w:pBdr {nsdecls("w")}>'
        f'  <w:left w:val="single" w:sz="18" w:space="8" w:color="{border_hex}"/>'
        f"</w:pBdr>"
    )
    pPr.append(shd)
    pPr.append(pBdr)


def add_page_number_footer(section, title: str):
    footer = section.footer
    p = footer.paragraphs[0]
    p.alignment = WD_ALIGN_PARAGRAPH.RIGHT
    r1 = p.add_run(f"{title}   |   第 ")
    set_run_font(r1, size_pt=8.5, color=COLOR_MUTED)

    fld1 = parse_xml(r'<w:fldSimple %s w:instr="PAGE"/>' % nsdecls("w"))
    p._p.append(fld1)

    r2 = p.add_run(" 页 / 共 ")
    set_run_font(r2, size_pt=8.5, color=COLOR_MUTED)

    fld2 = parse_xml(r'<w:fldSimple %s w:instr="NUMPAGES"/>' % nsdecls("w"))
    p._p.append(fld2)

    r3 = p.add_run(" 页")
    set_run_font(r3, size_pt=8.5, color=COLOR_MUTED)


def strip_md_links(text: str) -> str:
    return re.sub(r"\[([^\]]+)\]\([^)]+\)", r"\1", text)


def add_formatted_runs(paragraph, text: str, base_size: float = 9.5, base_color: RGBColor = COLOR_TEXT, base_bold: bool = False):
    cleaned = strip_md_links(text)
    tokens = re.split(r"(\*\*[^*]+\*\*|`[^`]+`)", cleaned)
    for tok in tokens:
        if not tok:
            continue
        if tok.startswith("**") and tok.endswith("**") and len(tok) > 4:
            r = paragraph.add_run(tok[2:-2])
            set_run_font(r, size_pt=base_size, bold=True, color=base_color)
        elif tok.startswith("`") and tok.endswith("`") and len(tok) > 2:
            r = paragraph.add_run(tok[1:-1])
            set_run_font(r, size_pt=base_size, bold=base_bold, color=COLOR_CODE if base_color == COLOR_TEXT else base_color)
        else:
            r = paragraph.add_run(tok)
            set_run_font(r, size_pt=base_size, bold=base_bold, color=base_color)


def set_table_borders(table, border_hex: str = "CBD5E1"):
    tblPr = table._tbl.tblPr
    borders = parse_xml(
        f'<w:tblBorders {nsdecls("w")}>'
        f'  <w:top w:val="single" w:sz="6" w:space="0" w:color="{border_hex}"/>'
        f'  <w:left w:val="single" w:sz="6" w:space="0" w:color="{border_hex}"/>'
        f'  <w:bottom w:val="single" w:sz="6" w:space="0" w:color="{border_hex}"/>'
        f'  <w:right w:val="single" w:sz="6" w:space="0" w:color="{border_hex}"/>'
        f'  <w:insideH w:val="single" w:sz="4" w:space="0" w:color="{border_hex}"/>'
        f'  <w:insideV w:val="single" w:sz="4" w:space="0" w:color="{border_hex}"/>'
        f"</w:tblBorders>"
    )
    tblPr.append(borders)


def set_cell_shading(cell, fill_hex: str):
    tcPr = cell._tc.get_or_add_tcPr()
    shd = parse_xml(f'<w:shd {nsdecls("w")} w:fill="{fill_hex}"/>')
    tcPr.append(shd)


def set_cell_margins(cell, top=80, bottom=80, left=110, right=110):
    tcPr = cell._tc.get_or_add_tcPr()
    tcMar = parse_xml(
        f'<w:tcMar {nsdecls("w")}>'
        f'  <w:top w:w="{top}" w:type="dxa"/>'
        f'  <w:bottom w:w="{bottom}" w:type="dxa"/>'
        f'  <w:left w:w="{left}" w:type="dxa"/>'
        f'  <w:right w:w="{right}" w:type="dxa"/>'
        f"</w:tcMar>"
    )
    tcPr.append(tcMar)


def parse_table_row(line: str) -> List[str]:
    stripped = line.strip()
    if stripped.startswith("|"):
        stripped = stripped[1:]
    if stripped.endswith("|"):
        stripped = stripped[:-1]
    return [cell.strip() for cell in stripped.split("|")]


def is_separator_row(line: str) -> bool:
    cells = parse_table_row(line)
    return bool(cells) and all(re.fullmatch(r":?-{2,}:?", c.replace(" ", "")) for c in cells)


def render_table(doc: Document, table_lines: List[str]):
    rows_raw = [parse_table_row(l) for l in table_lines if not is_separator_row(l)]
    if not rows_raw:
        return
    num_cols = max(len(r) for r in rows_raw)
    table = doc.add_table(rows=len(rows_raw), cols=num_cols)
    table.alignment = WD_TABLE_ALIGNMENT.CENTER
    table.autofit = True
    set_table_borders(table)

    for r_idx, row_vals in enumerate(rows_raw):
        row = table.rows[r_idx]
        trPr = row._tr.get_or_add_trPr()
        trPr.append(OxmlElement("w:cantSplit"))
        if r_idx == 0:
            trPr.append(OxmlElement("w:tblHeader"))

        for c_idx in range(num_cols):
            cell = row.cells[c_idx]
            cell.vertical_alignment = WD_ALIGN_VERTICAL.CENTER
            set_cell_margins(cell)
            val = row_vals[c_idx] if c_idx < len(row_vals) else ""
            lines = re.split(r"<br\s*/?>", val)

            is_header = r_idx == 0
            if is_header:
                set_cell_shading(cell, "1E3A8A")
            elif r_idx % 2 == 1:
                set_cell_shading(cell, "FFFFFF")
            else:
                set_cell_shading(cell, "F8FAFC")

            cell.text = ""
            for l_idx, subline in enumerate(lines):
                p = cell.paragraphs[0] if l_idx == 0 else cell.add_paragraph()
                p.paragraph_format.space_before = Pt(1)
                p.paragraph_format.space_after = Pt(1)
                p.paragraph_format.line_spacing = 1.15
                add_formatted_runs(
                    p,
                    subline.strip(),
                    base_size=9.0 if not is_header else 9.5,
                    base_color=RGBColor(0xFF, 0xFF, 0xFF) if is_header else COLOR_TEXT,
                    base_bold=is_header,
                )

    spacer = doc.add_paragraph()
    spacer.paragraph_format.space_before = Pt(0)
    spacer.paragraph_format.space_after = Pt(4)


def convert_md_to_docx(md_path: Path, docx_path: Path):
    text = md_path.read_text(encoding="utf-8")
    lines = text.splitlines()

    doc = Document()
    section = doc.sections[0]
    section.page_width = Cm(21.0)
    section.page_height = Cm(29.7)
    section.top_margin = Cm(2.0)
    section.bottom_margin = Cm(2.0)
    section.left_margin = Cm(1.8)
    section.right_margin = Cm(1.8)

    normal_style = doc.styles["Normal"]
    normal_style.font.name = FONT_NAME
    normal_style.font.size = Pt(10)

    doc_title = md_path.stem
    for l in lines:
        if l.startswith("# "):
            doc_title = l[2:].strip()
            break
    add_page_number_footer(section, doc_title)

    i = 0
    while i < len(lines):
        line = lines[i]
        stripped = line.strip()

        if not stripped or stripped == "---":
            i += 1
            continue

        # Table block
        if stripped.startswith("|") and "|" in stripped[1:]:
            tbl_lines = []
            while i < len(lines) and lines[i].strip().startswith("|"):
                tbl_lines.append(lines[i])
                i += 1
            render_table(doc, tbl_lines)
            continue

        # Blockquote block
        if stripped.startswith(">"):
            quote_lines = []
            while i < len(lines) and lines[i].strip().startswith(">"):
                quote_lines.append(lines[i].strip()[1:].strip())
                i += 1
            p = doc.add_paragraph()
            p.paragraph_format.space_before = Pt(4)
            p.paragraph_format.space_after = Pt(6)
            p.paragraph_format.left_indent = Cm(0.3)
            p.paragraph_format.right_indent = Cm(0.2)
            p.paragraph_format.line_spacing = 1.25
            style_callout(p)
            for q_idx, q_line in enumerate(quote_lines):
                if q_idx > 0:
                    p.add_run("\n")
                add_formatted_runs(p, q_line, base_size=9.5, base_color=COLOR_HEADING)
            continue

        # Headings
        if stripped.startswith("# "):
            p = doc.add_paragraph()
            p.paragraph_format.space_before = Pt(4)
            p.paragraph_format.space_after = Pt(10)
            p.paragraph_format.keep_with_next = True
            r = p.add_run(stripped[2:].strip())
            set_run_font(r, size_pt=17.0, bold=True, color=COLOR_PRIMARY)
            add_bottom_border(p, "1E3A8A", "16")
            i += 1
            continue

        if stripped.startswith("## "):
            p = doc.add_paragraph()
            p.paragraph_format.space_before = Pt(12)
            p.paragraph_format.space_after = Pt(5)
            p.paragraph_format.keep_with_next = True
            r = p.add_run(stripped[3:].strip())
            set_run_font(r, size_pt=13.0, bold=True, color=COLOR_PRIMARY)
            add_bottom_border(p, "CBD5E1", "6")
            i += 1
            continue

        if stripped.startswith("### "):
            p = doc.add_paragraph()
            p.paragraph_format.space_before = Pt(9)
            p.paragraph_format.space_after = Pt(3)
            p.paragraph_format.keep_with_next = True
            r = p.add_run(stripped[4:].strip())
            set_run_font(r, size_pt=11.0, bold=True, color=COLOR_HEADING)
            i += 1
            continue

        if stripped.startswith("#### "):
            p = doc.add_paragraph()
            p.paragraph_format.space_before = Pt(6)
            p.paragraph_format.space_after = Pt(2)
            p.paragraph_format.keep_with_next = True
            r = p.add_run(stripped[5:].strip())
            set_run_font(r, size_pt=10.5, bold=True, color=COLOR_HEADING)
            i += 1
            continue

        # Bullet / numbered list
        bullet_match = re.match(r"^(\s*)([-•*]|\d+\.)\s+(.*)$", line)
        if bullet_match:
            indent_spaces = len(bullet_match.group(1))
            marker = bullet_match.group(2)
            body = bullet_match.group(3)
            p = doc.add_paragraph()
            p.paragraph_format.left_indent = Cm(0.5 + (indent_spaces // 2) * 0.4)
            p.paragraph_format.space_before = Pt(1.5)
            p.paragraph_format.space_after = Pt(2)
            p.paragraph_format.line_spacing = 1.2
            prefix = "• " if marker in ("-", "*", "•") else f"{marker} "
            r_pre = p.add_run(prefix)
            set_run_font(r_pre, size_pt=9.5, bold=True, color=COLOR_PRIMARY)
            add_formatted_runs(p, body, base_size=9.5)
            i += 1
            continue

        # Normal paragraph
        p = doc.add_paragraph()
        p.paragraph_format.space_before = Pt(2)
        p.paragraph_format.space_after = Pt(4)
        p.paragraph_format.line_spacing = 1.25
        add_formatted_runs(p, stripped, base_size=9.8)
        i += 1

    docx_path.parent.mkdir(parents=True, exist_ok=True)
    doc.save(str(docx_path))


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()


def load_catalog(docs_dir: Path) -> list[dict]:
    catalog_path = docs_dir / "manuals-catalog.json"
    if not catalog_path.exists():
        raise FileNotFoundError(f"缺少手册目录注册表: {catalog_path}")
    return json.loads(catalog_path.read_text(encoding="utf-8"))


def read_app_version(root: Path) -> str:
    pkg_path = root / "package.json"
    if pkg_path.exists():
        try:
            ver = json.loads(pkg_path.read_text(encoding="utf-8")).get("version")
            if ver:
                return f"v{ver}" if not str(ver).startswith("v") else str(ver)
        except Exception:
            pass
    return "v2.6.3"


def extract_latest_date(md_path: Path) -> str:
    if md_path.exists():
        text = md_path.read_text(encoding="utf-8")
        dates = re.findall(r"^##\s+(\d{4}-\d{2}-\d{2})\b", text, flags=re.MULTILINE)
        if dates:
            return max(dates)
    return datetime.datetime.now().strftime("%Y-%m-%d")


def sync_docs(root: Path) -> int:
    docs_dir = root / "docs"
    word_dir = docs_dir / "word"
    word_dir.mkdir(parents=True, exist_ok=True)

    catalog = load_catalog(docs_dir)
    catalog_changed = False
    for item in catalog:
        if item.get("id") != "changelog-report":
            continue
        cur_md = docs_dir / item["mdFile"]
        if not cur_md.exists():
            candidates = sorted(docs_dir.glob("更新日志-*.md"), reverse=True)
            if candidates:
                cur_md = candidates[0]
        latest_date = extract_latest_date(cur_md)
        target_name = f"更新日志-{latest_date}"
        target_md = f"{target_name}.md"
        target_docx = f"{target_name}.docx"
        if cur_md.exists() and cur_md.name != target_md:
            cur_md.replace(docs_dir / target_md)
        for old_docx in list(word_dir.glob("更新日志-*.docx")) + [word_dir / "CHANGELOG-1.docx"]:
            if old_docx.exists() and old_docx.name != target_docx:
                old_docx.unlink()
        if (
            item.get("mdFile") != target_md
            or item.get("docxFile") != target_docx
            or item.get("title") != target_name
            or item.get("shortTitle") != target_name
        ):
            item["title"] = target_name
            item["shortTitle"] = target_name
            item["mdFile"] = target_md
            item["docxFile"] = target_docx
            catalog_changed = True
    if catalog_changed:
        (docs_dir / "manuals-catalog.json").write_text(
            json.dumps(catalog, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
        )

    manifest_items = []

    for item in catalog:
        md_file = docs_dir / item["mdFile"]
        if not md_file.exists():
            print(f"[ERROR] 缺少源 Markdown 文件: {md_file}", file=sys.stderr)
            return 1
        out_file = word_dir / item["docxFile"]
        convert_md_to_docx(md_file, out_file)

        stat_md = md_file.stat()
        stat_docx = out_file.stat()
        updated_at = datetime.datetime.fromtimestamp(stat_md.st_mtime).strftime("%Y-%m-%d %H:%M")
        manifest_items.append(
            {
                "id": item["id"],
                "mdFile": item["mdFile"],
                "docxFile": item["docxFile"],
                "mdSha256": sha256_file(md_file),
                "mdBytes": stat_md.st_size,
                "docxBytes": stat_docx.st_size,
                "updatedAt": updated_at,
            }
        )
        print(f"Exported: {out_file.name} ({stat_docx.st_size} bytes)")

    manifest = {
        "version": read_app_version(root),
        "syncedAt": datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
        "count": len(manifest_items),
        "items": manifest_items,
    }
    manifest_path = docs_dir / "manuals-manifest.json"
    manifest_path.write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"Manifest: {manifest_path.name} ({len(manifest_items)} items)")

    zip_path = docs_dir / "操作手册.zip"
    tmp_zip = docs_dir / "操作手册.zip.tmp"
    today_str = datetime.datetime.now().strftime("%Y-%m-%d")
    with zipfile.ZipFile(tmp_zip, "w", zipfile.ZIP_DEFLATED) as zout:
        for item in catalog:
            docx_file = word_dir / item["docxFile"]
            arc_name = f"系统更新日志-{today_str}.docx" if item["id"] == "changelog" else item["docxFile"]
            zout.write(docx_file, arc_name)
    tmp_zip.replace(zip_path)
    print(f"Bundle: {zip_path.name} ({zip_path.stat().st_size} bytes)")
    return 0


def check_docs(root: Path) -> int:
    docs_dir = root / "docs"
    word_dir = docs_dir / "word"
    manifest_path = docs_dir / "manuals-manifest.json"

    catalog = load_catalog(docs_dir)
    if not manifest_path.exists():
        print(f"[FAIL] 缺少文档同步清单 {manifest_path}，请先执行 npm run docs:sync", file=sys.stderr)
        return 1

    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    manifest_map = {x["id"]: x for x in manifest.get("items", [])}
    app_ver = read_app_version(root)
    if manifest.get("version") != app_ver:
        print(f"[FAIL] 文档清单版本 ({manifest.get('version')}) 与 package.json ({app_ver}) 不一致，请执行 npm run docs:sync", file=sys.stderr)
        return 1

    errors = []
    for item in catalog:
        mid = item["id"]
        md_file = docs_dir / item["mdFile"]
        docx_file = word_dir / item["docxFile"]
        if not md_file.exists() or md_file.stat().st_size == 0:
            errors.append(f"{mid}: 缺少或空 Markdown 文件 {md_file.name}")
            continue
        if not docx_file.exists() or docx_file.stat().st_size == 0:
            errors.append(f"{mid}: 缺少或空 Word 文件 {docx_file.name}")
            continue
        rec = manifest_map.get(mid)
        if not rec:
            errors.append(f"{mid}: 未在 manuals-manifest.json 中登记")
            continue
        actual_hash = sha256_file(md_file)
        if rec.get("mdSha256") != actual_hash:
            errors.append(f"{mid}: {md_file.name} 已修改但未重新同步 Word（SHA-256 不一致）")

    if errors:
        print("[FAIL] 操作手册一致性检查未通过：", file=sys.stderr)
        for e in errors:
            print(f"  - {e}", file=sys.stderr)
        print("请运行 `npm run docs:sync` 更新 Word 与清单后再提交/部署。", file=sys.stderr)
        return 1

    knowledge_path = docs_dir / "system-knowledge.json"
    if not knowledge_path.exists() or knowledge_path.stat().st_size == 0:
        print("[FAIL] 缺少系统知识文件 docs/system-knowledge.json，请运行 npm run docs:sync", file=sys.stderr)
        return 1
    try:
        k_data = json.loads(knowledge_path.read_text(encoding="utf-8"))
        if k_data.get("version") != app_ver:
            print(f"[FAIL] system-knowledge.json 版本 ({k_data.get('version')}) 与 {app_ver} 不一致，请运行 npm run docs:sync", file=sys.stderr)
            return 1
    except Exception as ex:
        print(f"[FAIL] system-knowledge.json 解析失败: {ex}", file=sys.stderr)
        return 1

    print(f"[OK] 全套 {len(catalog)} 份操作手册 (.md <-> .docx <-> manifest + system-knowledge.json) 校验一致 ({app_ver})。")
    return 0


def main():
    parser = argparse.ArgumentParser(description="Sync or check operation manuals.")
    parser.add_argument("--check", action="store_true", help="Verify md/docx/manifest consistency")
    args = parser.parse_args()
    root = Path(__file__).resolve().parent.parent
    rc = check_docs(root) if args.check else sync_docs(root)
    sys.exit(rc)


if __name__ == "__main__":
    main()
