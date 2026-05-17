---
name: review
description: Surface concepts the user knew well but has started to forget, then reinforce them through an explain-back quiz. Use when the user types /review, /review N (batch of N), or asks "what should I refresh?"
---

# /review — surface decaying knowledge and reinforce through explain-back

## What this does

Some concepts the user knew well a few weeks ago have started to fade — the model's decayed mastery is materially below the stored value. This skill picks N of those, asks the user to explain each one back, and updates the model based on how well they do.

The aim is **high-signal reinforcement**: focus on what the user HAD known well, not what they never knew.

## Selection criteria

A concept qualifies for review if:
- `mastery_stored - mastery > 0.3` (has decayed materially from peak)
- `depth ∈ {EXPLAIN, TEACH}` (the user once understood it — RECOGNIZE-only concepts aren't worth quizzing)
- not soft-deleted

Default batch size: 5. `/review N` overrides.

## Steps

### 1. Pick the batch

- Call `get_user_summary`. Iterate `top_mastery` and `recent_concepts` (deduped).
- For each candidate, compute `decay_drop = mastery_stored - mastery`. Keep where `decay_drop > 0.3` AND `depth ∈ {EXPLAIN, TEACH}`.
- If fewer than N qualify, relax the threshold to `decay_drop > 0.2` to fill.
- If still empty, tell the user verbatim:
  ```
  Nothing has decayed enough to be worth reviewing right now.
  Either the model is fresh, or everything's been recently reinforced.
  ```
  and stop.
- Sort by `decay_drop` descending; take top N.

### 2. Quiz one at a time — **do not show mastery numbers to the user**

For each candidate:

```
**Review N of M — <name>**

Explain it back to me as if I'd never heard of it.
(Or say `pass` to skip.)
```

Wait for the user's response.

### 3. Grade each response with the recall rubric

| Response quality                                            | Delta  | depth_observed | Notes |
|------------------------------------------------------------|--------|----------------|-------|
| Accurate, structured, uses prior known anchors             | +0.30  | EXPLAIN        | reinforces existing depth |
| Vague but mostly right                                     | +0.10  | (no change)    | partial credit |
| Wrong, confused, or `pass`                                 | -0.20  | (no change)    | also log a Confusion |
| Goes beyond — explains nuance / teaches it                 | +0.50  | TEACH          | breakthrough |

**Don't tell the user the delta as you grade.** Give brief, useful feedback ("right," "close — you mentioned X but missed Y," "let me clarify — …"). The numbers appear in the final summary, not inline.

### 4. After all N, show the batched preview

```
Review session summary (5 concepts):

  Knowledge Graph        →  +0.30  EXPLAIN  ("explained nodes+edges clearly")
  Cypher                 →  -0.20            ("couldn't recall MATCH syntax" → Confusion logged)
  Vector indexing        →  +0.50  TEACH    ("taught it with the cosine analogy")
  Embeddings             →  +0.10            ("vague but mostly right")
  Soft delete pattern    →  +0.30  EXPLAIN

Episode: review "5 concepts — graph layer fade-check"

Save? (yes / no / edit)
```

### 5. On approve, call `update_user_model` with the full batch

- One episode for the whole session, not per concept.
- `source: 'review'`, `title: 'review N concepts — <theme if obvious>'`.
- Pass all the signals in `signals[]`.
- Pass the Confusions in `confusions[]` (with `status: 'open'`, `what_went_wrong: 'couldn't recall during review'`, `related_concept: <name>`).

### 6. Report final in 1–2 lines

```
Reinforced. 3 strengthened, 1 confusion logged, 1 partial.
```

## Rules

- **Never show mastery numbers during the quiz.** Would bias the user's effort. Numbers appear only in the final summary.
- **`pass` is a valid response** — counts as the wrong/can't tier (-0.20 + Confusion).
- **Confusions are auto-logged on wrong/pass** — `what_went_wrong: "couldn't recall during review"`, `status: open`. The user can /review them again later or /correct to mark resolved.
- **Episode source is always `review`.** One episode per session.
- **Batched write, one confirm.** Don't write per-concept — the user might want to change their mind, and one episode is cleaner for audit.
- **If the user bails mid-quiz** (says "stop"/"quit"), abort cleanly — write nothing. Tell them: "stopped — no signals saved."
- **Don't call /explain inside /review.** If the user gets one wrong and asks "explain it," fine to talk inline, but the Confusion gets logged via /review's pipeline. Keep the data path clean.
- **Don't requeue what you just reviewed in the same session.** If you reinforced 5 concepts, /review again should pick a different 5 (or report "no more candidates").
