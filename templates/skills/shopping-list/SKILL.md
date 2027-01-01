---
name: shopping-list
description: Maintain a single persistent, deduplicated shopping list note ("compra") when the owner adds, removes, or checks grocery/shopping items
---

# Shopping list

Use this skill whenever the owner adds, removes, checks off, or asks about items on their shopping list.

## Rules

1. **Always use one note named `compra`** via `read_note` and `save_note`. Never create extra notes like `compra-2`, `llista`, or `supermercat`.
2. **Read before writing:** always call `read_note({ name: "compra" })` first so existing items are preserved.
3. **Merge idempotently:**
   - Keep one item per line as `- <item>`.
   - Deduplicate case-insensitively (do not add an item that is already on the list).
   - Remove items cleanly when the owner says they already bought them or asks to remove them.
4. **Keep replies brief:** confirm changes in 1-2 short lines, or return the current bullet list when asked what is left.
