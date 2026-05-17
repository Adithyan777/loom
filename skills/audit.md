---
name: audit
description: Read-only health check of the loom user-model graph. Surfaces orphan concepts, stale-but-high mastery, embedding duplicates, empty summaries, and open confusions — each with the specific /correct command to fix it. Use when the user types /audit, asks "is my graph healthy," or periodically.
---

# /audit — graph health check (read-only)

## What this does

Over time, the graph accumulates dust: concepts that lost all edges to other concepts, concepts that "show mastery 0.9" but haven't been touched in 6 months, near-duplicate concepts that slipped past dedup, concepts with no summary, and open Confusions never resolved.

This skill calls `audit_graph` once and presents the findings as a prioritized report with concrete `/correct` commands the user can copy. **It doesn't fix anything** — the user decides what to act on.

## Steps

### 1. Call `audit_graph`

Default args are fine. Only override if the user passed hints:
- "stricter duplicate threshold" → `duplicate_threshold: 0.95`
- "more examples" → `limit_per_check: 20`
- "very stale" → `stale_decayed_below: 0.2`

### 2. If `total_findings === 0`, render the clean state

```
Graph is healthy. Nothing to clean up right now.

(Audited 2026-MM-DD HH:MM, <total concept count> concepts checked.)
```

Stop.

### 3. Otherwise, render findings in priority order (the order the tool returns)

For each finding with `count > 0`, render a section like:

```
### Open confusions     [severity: high] · 3 finding(s)

Confusion nodes you logged but haven't resolved.

Top examples:
  • "couldn't recall MATCH syntax during review" (first seen 2026-05-10)
  • "didn't follow the attention mask explanation" (first seen 2026-05-12)
  • "kept conflating MERGE with CREATE" (first seen 2026-05-14)

Suggested fix:
  Run /review on the related concept; or /correct set_property to mark
  status=resolved if the confusion is gone.

Concrete commands:
  /review Cypher
  /correct set_property "<concept-name>" status resolved "<your resolution>"
```

### 4. Generate the "Concrete commands" block per check type

- **open_confusions** →
  ```
  /review <related-concept-name>
  /correct set_property "<concept-name>" status resolved "<your resolution>"
  ```
- **stale_but_high** →
  ```
  /review                                # attempt reinforcement (the natural fix)
  /correct set_mastery "<name>" 0.3 "decay is real"   # accept the decay
  ```
- **embedding_duplicates** → describe both nodes side by side, suggest soft_delete of one:
  ```
  Candidate pair: "Cypher" ↔ "Cypher language"  (cosine 0.94)
  /correct soft_delete "Cypher language" "duplicate of Cypher"
  ```
  Note clearly: "Merge action not yet exposed in /correct (v1) — soft_delete one side, /learn against the survivor."
- **orphans** →
  ```
  /correct soft_delete "<name>" "never came up again"
  ```
- **empty_summaries** →
  ```
  /correct set_property "<name>" user_summary "<your one-line summary>"
  ```

### 5. Footer

End with:

```
Total findings: <N>. None are urgent unless any are marked severity=high.
```

## Rules

- **Read-only.** Never call `update_user_model` or `correct_user_model` from this skill. Suggest commands; the user runs them.
- **Use names from examples, never IDs**, in the user-facing report. (Internal Confusion entries don't have names — use their `what_went_wrong` text in quotes instead.)
- **Group by check** (not by node). Easier to act on a category at a time.
- **High-severity findings first**. The `audit_graph` tool already orders findings by priority (open_confusions → stale_but_high → embedding_duplicates → orphans → empty_summaries). Render in that order.
- **For embedding_duplicates, always show both names side by side** so the user can quickly see if they're really the same concept:
  ```
  • "Cypher" ↔ "Cypher language"  (cosine 0.94)
  ```
- **Don't suggest "merge" for duplicates** — merge isn't in /correct's v1 action set. Suggest soft_delete + re-/learn.
- **Don't recommend running every command immediately.** The point of the report is for the user to pick which to act on — not to nag them through cleanup.
- **If audit_graph itself fails**, report the error verbatim and stop. Don't synthesize partial findings from primitives — the tool is the source of truth.
- **Don't auto-suggest /audit cadence.** If the user wants a reminder, they can wire a cron or just remember.
