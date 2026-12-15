---
name: documents
description: Create and edit Word (.docx) documents with python-docx, including headings, tables and images, then verify the saved file.
---

# Documents

Use this skill when the user asks for a Word document, a report, a letter, a
proposal or any other `.docx` file. The container ships pinned Python libraries;
`python-docx` creates and edits `.docx` files.

## Workflow

1. Check whether the user attached a source document or notes. If so, read them
   first (PDFs and images are attached inline or under `uploads/`).
2. Decide the document structure before writing code: title, short sections,
   tables for comparisons, and a closing line. Keep prose direct and concrete.
3. Write a small Python script in the workspace (for example
   `scripts/make_doc.py`) and run it with `python3`. Put the output under
   `reports/` or the workspace root, never outside the workspace.
4. Verify the file exists and is non-empty. If `python-docx` can reopen it, list
   the paragraph count to catch a broken save.
5. Upload the finished `.docx` to the thread with the `send_file` Slack tool and
   summarise what is inside in two or three bullets.

## Example

```python
from docx import Document
from docx.shared import Pt

doc = Document()
doc.add_heading("Project update", level=1)
doc.add_paragraph("This update covers the current milestone and next steps.")
table = doc.add_table(rows=1, cols=2)
table.style = "Light Grid Accent 1"
table.rows[0].cells[0].text = "Item"
table.rows[0].cells[1].text = "Status"
row = table.add_row().cells
row[0].text = "Draft"
row[1].text = "Complete"

doc.save("reports/update.docx")
```

Style notes: use built-in heading levels for navigation, keep tables narrow
enough to read on a page, insert images from workspace files with
`doc.add_picture(path, width=Inches(5))`, and do not paste secrets or tokens
into a document. Do not use a macro-enabled format: plain `.docx` only.
