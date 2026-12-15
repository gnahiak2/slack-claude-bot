---
name: spreadsheets
description: Build and modify Excel (.xlsx) workbooks with openpyxl, with typed headers, formulas, column widths and freeze panes, then verify the file.
---

# Spreadsheets

Use this skill when the user wants an Excel workbook, a data table, a budget,
an export or a `.xlsx` model. The image includes pinned `openpyxl` for reading
and writing `.xlsx` files.

## Workflow

1. Inspect any attached data first (CSV, text, PDF or existing spreadsheet in
   `uploads/`). Do not invent numbers the user did not supply.
2. Write a Python script under `scripts/` that builds the workbook and saves it
   under `reports/` (or the workspace root).
3. Use a small number of sheets with clear names. Row 1 is a bold header with a
   fill colour, columns are widened to fit, and a frozen header row makes long
   sheets usable. Write formulas as formulas (for example `=SUM(B2:B10)`), not
   just hard-coded totals.
4. Reopen the saved workbook in the same script or a second check and print the
   sheet names, row count and a sample cell so a broken write is caught.
5. Upload the `.xlsx` with `send_file` and give a short summary of the sheets
   and the headline numbers.

## Example

```python
from openpyxl import Workbook
from openpyxl.styles import Font, PatternFill
from openpyxl.utils import get_column_letter

wb = Workbook()
ws = wb.active
ws.title = "Budget"
headers = ["Item", "Cost"]
ws.append(headers)
for cell in ws[1]:
    cell.font = Font(bold=True, color="FFFFFF")
    cell.fill = PatternFill("solid", fgColor="2C6BED")
ws.append(["Hosting", 120])
ws.append(["Domains", 30])
ws.append(["Total", "=SUM(B2:B3)"])
ws.freeze_panes = "A2"
for col in range(1, len(headers) + 1):
    ws.column_dimensions[get_column_letter(col)].width = 18
wb.save("reports/budget.xlsx")

check = __import__("openpyxl").load_workbook("reports/budget.xlsx", data_only=False)
print(check.sheetnames, check["Budget"]["B4"].value)
```

Never store credentials in a workbook. Keep personal data minimal and only what
the requester supplied.
