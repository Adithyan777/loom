---
name: me
description: Show what the loom user model thinks of you — the trust loop. Use when the user asks "what do you know about me," "show me my profile," or types /me.
---

# /me — show the user-model snapshot

Loom maintains a model of **the user, not the world**. The graph captures concepts you understand, analogies you use, mental frames you reach for, your vocabulary, your preferences, and prior confusions — never topic definitions or world knowledge.

This skill shows what's in the model so the user can verify or correct it. It is the trust loop. Without it, every other skill builds on an unverifiable assumption.

## Steps

1. Call the loom MCP tool `get_user_summary` with no arguments.
2. If the response has `concept_count === 0`, render the empty state and stop.
3. Otherwise, render the snapshot in the five sections below, in this exact order.
4. End with: `Anything wrong? Use /correct to fix.`

## Empty state output

Print verbatim (Markdown):

```
The model knows nothing about you yet.

Two ways to start:
  • Run `/loom-onboard` for a guided interview
  • Just keep working — call `/learn` whenever something clicks
```

Then stop.

## Populated output — five sections, in order

### 1. Persona (2–3 sentences, third person)

Infer a brief narrative from the user's preferences and any mental frames present (call `query_user_model` only if you need extra context — usually `get_user_summary` is enough). Tone: factual.

Example: "Prefers code-first explanations with low formality. Reasons about systems through the request lifecycle. Recent sessions have centered on graph databases."

If preferences and frames are both empty, **skip this section entirely** (don't write a header).

### 2. Top mastery (Markdown table, ≤5 rows)

| Concept | Depth | Mastery |
|---------|-------|---------|
| ...     | ...   | 0.XX    |

Source: `top_mastery`. Show decayed mastery to 2 decimals. Append ` (seed)` to any concept name where depth is `NONE` and mastery < 0.1.

### 3. Recent (Markdown table, ≤5 rows)

| Concept | Last touched | Mastery |
|---------|--------------|---------|

Source: `recent_concepts`. Convert `last_reinforced` to a relative phrase: "today", "yesterday", "3 days ago", "2 weeks ago", "1 month ago".

### 4. Preferences (bullet list)

```
- explanation_style = code-first (conf 0.90)
- depth_preference  = scaffolded (conf 0.70)
```

One bullet per dimension. If `preferences` is empty, skip this section entirely.

### 5. Recent sessions (bullet list, ≤5)

```
- 2026-05-17 chat_chunk: "graph databases — second pass"
- 2026-05-16 manual:     "first ingest"
```

Source: `recent_episodes`. Date as YYYY-MM-DD. Source verbatim. Title in quotes; if no title, use the summary; if neither, just "(untitled)".

### Closing line

```
Anything wrong? Use /correct to fix.
```

## Rules

- **No node IDs in the output.** Use names — /correct can resolve names back to IDs.
- **Show only decayed mastery**, never `mastery_stored`. The current value is the truth.
- **No padding. No coaching. No predictions.** This is verification UI, not a pep talk.
- **No emojis. No cheerleading.** No "great progress!" or "you're crushing it!"
- **Never call `update_user_model` or `correct_user_model` from this skill.** /me is read-only.
- **If `get_user_summary` fails**, report the error inline and stop. Don't try to assemble a snapshot from partial data.
