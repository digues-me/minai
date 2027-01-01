---
name: expenses
description: Record receipts, tickets, and household expenses in a single structured note ("despeses") with deduplication and accurate totals
---

# Expenses ledger

Use this skill whenever the owner sends a receipt photo, invoice, or expense to record, or asks how much they spent.

## Rules

1. **Always use one note named `despeses`** via `read_note` and `save_note`.
2. **Read before writing:** call `read_note({ name: "despeses" })` first to preserve existing entries and prevent duplicates (same date, merchant, and total).
3. **Line format:** append one line per expense:
   `YYYY-MM-DD | <merchant> | <total> <currency> | <category> | <short note>`
4. **Extract the final total carefully:** never confuse a subtotal or discount with the final payable total. If the total is illegible or missing, do not guess — ask the owner only for that missing value.
5. **Summarize from the file:** when asked for totals (e.g. monthly spend), read `despeses` and calculate the sum from recorded lines. Never invent numbers.
