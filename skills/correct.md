---
name: correct
description: User-driven correction of the loom user model. Use when the user says things like "I don't actually know X," "stop using that analogy," "I prefer Y," or types /correct.
---

# /correct — fix what the model has wrong about the user

## What this does

The user is telling you the model has them wrong. Your job: parse the natural-language correction, map it to one structured `correct_user_model` action, resolve the target node by name, and apply it. The user should feel like they're talking, not filing a ticket.

## Action mapping

| User intent (paraphrase from real examples) | Action | Destructive? |
|---|---|---|
| "I don't actually know X" / "I'm worse at X than that" | `reset_mastery` on the Concept | Yes |
| "Set my mastery for X to ~0.4" / "I'd say I'm about half" | `set_mastery` on the Concept | Sometimes |
| "Stop using the burrito analogy" / "that analogy doesn't work for me" | `soft_delete` on the matching Analogy | Yes |
| "Delete the concept X" / "I never knew that" | `soft_delete` on the Concept | Yes |
| "I prefer code-first explanations" / "be less formal" | `set_preference(dimension, value)` | No |
| "The summary of X should be ..." | `set_property(target=X, prop=user_summary, value=...)` | No |
| "X and Y are actually the same" | Not supported in v1 (merge not exposed) — apologize, suggest noting it for `/audit`, optionally log via /learn as a Confusion |

If the user's correction doesn't fit any of the above, ask a clarifying question. Don't guess.

## Steps

### 1. Parse the user's input

Identify four pieces:
- `action` — one of `reset_mastery`, `set_mastery`, `set_property`, `soft_delete`, `set_preference`
- `target` — for actions on a node: which node (by name)? for `set_preference`: which dimension?
- `value` — depends on the action (mastery number, property+value, preference value, etc.)
- `reason` — the user's exact words, or a close paraphrase if their input was long

### 2. Resolve the target node (for node-targeted actions)

- For `set_preference`: target is `{ dimension: "<name>" }` — no node lookup needed.
- For everything else:
  - Try exact name match first. Call `search_by_topic` with the target name as the query and `top_k: 5`.
  - If exactly one hit, use it.
  - If multiple plausible hits, **list them and ask** the user to pick:
    ```
    Multiple candidates for "Cypher":

      • Cypher (ConceptKnown, mastery 0.40)
      • Cypher Suite (ConceptKnown, mastery 0.20)

    Which one?
    ```
  - If no plausible hits, say so and stop:
    ```
    No node found matching "X" in the graph. Did you mean one of these? <suggestions from search_by_topic>
    ```

### 3. For destructive actions, preview and confirm

Destructive actions are: `reset_mastery`, `set_mastery` where the drop > 0.3, `soft_delete`.

Show what will change in 1–2 lines and wait for `yes / no`:

```
Will reset_mastery on 'recursion' (currently 0.65 EXPLAIN → 0 NONE).
Reason: "I don't actually know recursion well"

Confirm? (yes / no)
```

If the user says no, abort and report nothing was changed.

### 4. For benign actions, just call

`set_preference` and `set_property` go through immediately. No confirmation needed.

### 5. Call `correct_user_model`

Pass `{ action, target, value?, reason }` to the loom MCP tool `correct_user_model`. Always include `reason` — it's required and ends up in the audit log.

The `target` shape depends on the action:
- Node actions: `{ label: "ConceptKnown" | "Analogy" | ..., name: "<name>" }` (or `{ label, id }` if you already have the UUID)
- `set_preference`: `{ dimension: "<name>" }`

### 6. Report in one line

```
Reset mastery on 'recursion'. Done.
```

or

```
Set preference explanation_style = math-first (conf 0.85). Done.
```

## Rules

- **`reason` is required for every correction.** Use the user's actual phrasing — it goes into the audit log and to your future self months from now.
- **Don't invent corrections.** If the user's input is ambiguous, ask a clarifying question. Picking the closest action and hoping is a way to silently corrupt the model.
- **Confirm before destructive actions.** Confirm reset_mastery, soft_delete, and any set_mastery that drops the current value by more than 0.3.
- **No silent multi-action sequences.** If the user's correction requires 2+ tool calls (rare), describe the full plan and get one confirmation before running them.
- **Don't call `update_user_model` from /correct.** Corrections are a different episode source (`correction`) and a different tool. Stay in correction-land.
- **Don't call `query_user_model` for confirmation.** Use `search_by_topic` for name resolution and `get_node` if you need to show current values in the preview. Keep reads cheap.
- **Soft delete is the only delete.** There is no hard delete in v1; don't pretend otherwise.
