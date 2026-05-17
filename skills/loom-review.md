---
name: loom-review
description: Guided spaced-repetition session. Shows a brief pre-context banner, optionally filters by theme, runs /review, then shows a delta table of mastery changes. Use when the user types /loom-review, /loom-review <theme>, or asks for a review session.
---

# /loom-review — guided spaced-rep session

## What this does

Wraps the `/review` atom with a context banner before and a mastery-delta summary after. The user sees where they stood, does focused reinforcement, and sees exactly what moved.

## Steps

### 1. Pre-context banner

Call the loom MCP tool `get_user_summary`. Build the banner:

```
**Review session**

  Total concepts:    <by_label.ConceptKnown>
  Decaying (drop > 0.3, depth ≥ EXPLAIN):  <count>
```

To compute the decaying count yourself: iterate `top_mastery` + `recent_concepts` (deduped by id), keep entries where `mastery_stored - mastery > 0.3` AND `depth ∈ {EXPLAIN, TEACH}`.

If decaying count is 0, print and exit:

```
Nothing has decayed enough to be worth reviewing.
Either the model is fresh, or everything's been recently reinforced.
```

### 2. Theme filtering (only if the user passed an argument)

If the user ran `/loom-review <theme>`:

1. Call `search_by_topic({ query: '<theme>', labels: ['ConceptKnown'], top_k: 20 })`.
2. Intersect those concept IDs with the decaying set from step 1.
3. If intersection is empty:
   ```
   No decayed concepts match "<theme>". Try /loom-review (no theme) to see all.
   ```
   Then exit.
4. Otherwise, the intersection is your candidate pool.

If no theme, the full decaying set IS the candidate pool.

### 3. Capture baseline mastery (needed for the post-summary delta)

Before invoking /review, snapshot each candidate's current `mastery` (decayed), `mastery_stored`, and `depth`. Hold these in your working context — you'll diff against them after /review writes.

### 4. Invoke /review

Invoke the `review` skill via the Skill tool. Pass the batch size:
- Default 5 if user didn't specify a count.
- If user ran `/loom-review 7` or `/loom-review <theme> 7`, pass 7.

The atom handles the quiz loop, grading, preview, and write.

### 5. Post-summary delta table

After /review returns (or exits), re-fetch each candidate's current state. Easiest path: call `get_user_summary` again and pluck the same ids; or `get_node` per id if simpler.

Print the delta table:

```
Reinforced this session:

  Concept                Before     After                 Δ
  ----------------------------------------------------------
  Knowledge Graph        0.45       0.75 EXPLAIN          +0.30
  Cypher                 0.32       0.12                  -0.20  (confusion logged)
  Vector indexing        0.50       1.00 TEACH            +0.50
  Embeddings             0.40       0.50                  +0.10
  Soft delete pattern    0.55       0.85 EXPLAIN          +0.30
```

Show:
- `Before`: the baseline mastery (decayed) captured in step 3.
- `After`: the new mastery, plus the new depth if it changed.
- `Δ`: signed change; add `(confusion logged)` if the change was negative and a Confusion was created in this session.

End with a 1-line summary:

```
<N> strengthened, <N> confusion(s) logged, <N> partial.
```

## Rules

- **Pre-banner is short** — 2-3 lines, not a wall of stats.
- **If theme matches nothing in the decaying set, stop.** Don't silently fall back to all decaying — the user had a specific intent.
- **Always show the post-summary**, even for a single concept. The delta IS the value the meta-skill adds over /review.
- **Don't write anything from this skill directly.** /review does the writes; this meta-skill is read + orchestrate + display.
- **Capture baseline BEFORE invoking /review**, not after — otherwise the diff is zero.
- **If /review exits early** (user said "stop"), show whatever it did write (might be nothing); skip the delta table if no concepts were processed.
