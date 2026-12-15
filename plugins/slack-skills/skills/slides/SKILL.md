---
name: slides
description: Create a PowerPoint (.pptx) deck with python-pptx using a clear title, one idea per slide and readable layouts, then verify the saved presentation.
---

# Slides

Use this skill when the user asks for a presentation or a `.pptx` deck. The
container ships pinned `python-pptx`, which reads and writes PowerPoint files.

## Workflow

1. Collect the material from the thread, attachments or the workspace. Decide
   on a short storyline: title slide, a handful of message slides, then next
   steps. One idea per slide, at most about six bullets.
2. Write a Python script under `scripts/` and output the deck under `reports/`.
3. Use a consistent 16:9 slide size, a readable title/body size, and blank or
   title-and-content layouts. Add speaker notes for detail that should not crowd
   the slide. Charts and images should come from workspace files the user
   supplied or data you computed; never fabricate a chart.
4. Reopen the presentation and print the slide count and title text to verify
   it saved correctly.
5. Upload the `.pptx` with `send_file` and summarise the deck structure in two
   lines.

## Example

```python
from pptx import Presentation
from pptx.util import Inches, Pt

prs = Presentation()
prs.slide_width = Inches(13.333)
prs.slide_height = Inches(7.5)

title = prs.slides.add_slide(prs.slide_layouts[0])
title.shapes.title.text = "Quarterly review"
title.placeholders[1].text = "Prepared for the team"

body = prs.slides.add_slide(prs.slide_layouts[1])
body.shapes.title.text = "What changed"
frame = body.placeholders[1].text_frame
frame.text = "Faster onboarding"
for line in ["Clearer support handover", "Lower hosting cost"]:
    paragraph = frame.add_paragraph()
    paragraph.text = line
    paragraph.font.size = Pt(20)

prs.save("reports/review.pptx")
print(len(Presentation("reports/review.pptx").slides), "slides")
```

Keep the output a plain `.pptx`; do not create macro-enabled `.pptm` files.
