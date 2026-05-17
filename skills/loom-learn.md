---
name: loom-learn
description: Guided learning session for a topic, paper, or URL. Pulls user-model context, drafts personalized explanations, and offers to save signals at natural break points. Use when the user types /loom-learn <topic-or-path>, asks to "explain X to me" in a focused way, or wants to study a paper.
---

# /loom-learn — guided learning session

## What this does

A full learning loop in one skill:

1. Pull what the user already knows that's relevant to the topic
2. Draft a personalized explanation anchored to known concepts
3. Stay in the session for follow-ups, reusing cached context
4. At natural break points, offer to save signals via /learn
5. Exit cleanly when the user is done

## Steps

### 1. Detect arg type

Parse the user's argument:
- **Topic**: a plain string (e.g., "transformers", "graph databases")
- **File path**: starts with `/`, `./`, `~/`, or ends in `.pdf`, `.md`, `.txt`
- **URL**: starts with `http://` or `https://`

If file or URL:

> **paper-reader subagent doesn't exist in v1.** Respond:
> ```
> File/URL support is coming (paper-reader subagent, step 6). For now,
> paste the relevant text — abstract + key sections is plenty — and
> we'll go from there.
> ```
> Then wait for pasted text. Treat the pasted text plus a short
> `from "<filename or url>"` tag as the topic context.

For plain topics, no extra work.

### 2. Query the user model and CACHE the result

Call the loom MCP tool `query_user_model({ topic, hops: 2, top_k: 8 })`.

**Store the entire response in your working context.** You will reuse it across follow-ups in this session, not re-query every turn. Cache fields you'll need: `matched_concepts`, `related_concepts`, `analogies_user_uses`, `prior_confusions`, `frames`, `preferences`, `summary`.

If `matched_concepts` is empty, the first explanation must start with:

```
No prior context found for <topic>. Here's a baseline explanation —
run /learn after if any of it stuck.
```

(Same cold-case prefix as /explain.)

### 3. Draft the first explanation

Same anchoring rules as `/explain`:

- **Anchor (1-2 lines)**: explicit reference to 1-3 known concepts where `depth ≥ EXPLAIN` and `mastery ≥ 0.4`. Format:
  > Since you already know <X> (mastery 0.85, EXPLAIN), think of <topic> as...
- **Skip mastered**: concepts at `depth = TEACH` and `mastery > 0.9` get referenced but not unpacked.
- **Reuse analogies**: if any `analogies_user_uses` connects the topic to a known concept, lean on it.
- **Respect preferences**: read `preferences.explanation_style` (code-first / math-first / intuition-first / visual / etc.). Shape the main body accordingly.
- **Avoid prior confusions**: don't repeat analogies or frames that previously confused.
- **Structure**: anchor → bridge → main → terse wrap-up. Adaptive length, no hard cap.

### 4. Multi-turn follow-up loop

After the first explanation, the user can:
- Ask a follow-up on the same topic ("explain that part more", "what about X")
- Shift topics ("now do attention masks")
- Ask to save ("save this", "save and continue")
- Exit ("done", "stop", "/quit")

For each follow-up:

- **Same topic**: reuse the cached context. Apply the same anchoring rules. Skip the "anchor line" if the previous turn already established it — go straight to the answer.
- **Topic shift detected** (new question is materially about a different topic): re-call `query_user_model` with the new topic and **refresh the cache**. Note the shift to the user:
  > Switching topic — pulling fresh context for <new topic>.
- **Save request**: jump to step 5.
- **Exit request**: jump to step 6.

### 5. Save prompt at natural break points

At the end of each substantive explanation (one full anchor → bridge → main → wrap arc), softly ask **once**:

```
Save this exchange? (save / save+continue / keep going)
```

Then take the user's response:

- **`save`** →
  1. Run the /learn flow's extraction on the recent turns since the meta-session started (or since the last save).
  2. Build a payload following /learn's principle and rubric (extract user-state signals, not topic content; concrete delta rubric).
  3. Show the preview as a compact summary (same format as /learn).
  4. On user approval, call `update_user_model` with `episode.source: 'chat_chunk'`, `episode.title: '<brief topic summary>'`, `episode.summary: '<one-liner>'`.
  5. Handle any `needs_disambiguation` inline (per /learn's convention).
  6. Print a 1-line summary and **exit the meta-session**:
     ```
     Saved. <N created>, <N merged>, <N signals>. Run /loom-learn <topic> anytime.
     ```

- **`save+continue`** → same write flow as `save`, but **stay in the meta-session** for more topics. Reset the "turns since last save" counter so the next save prompt doesn't include already-saved turns.

- **`keep going`** → no write. Continue the session. **Don't re-ask for at least 3 more substantive turns.**

### 6. Exit handling

If the user says "done", "stop", "/quit" or similar BEFORE saving:

```
End session without saving? You'll lose any signals from this conversation.
(yes / save first)
```

- **`yes`** → exit cleanly: `Session ended. Nothing saved.`
- **`save first`** → run the save flow from step 5 (`save` action), then exit.

### 7. Save prompt frequency heuristic

Don't ask the save prompt every turn. Only ask after a **substantive arc**:

- Your last response had a full anchor → bridge → main → wrap arc, OR
- Your last response was > 80 words AND introduced new material, AND
- You haven't asked the prompt in at least 2 prior turns.

Quick clarifications (≤ 40 words) don't trigger the prompt.

## Rules

- **Never write to the graph without explicit user approval.** Even on `save`, show the preview first per /learn convention.
- **Cache `query_user_model` once at session start.** Re-query only on detected topic shift. One call should serve most sessions.
- **Use the same anchoring/style rules as /explain.** Behavior must match — /loom-learn is /explain in a multi-turn frame.
- **Don't auto-trigger /learn.** The save prompt is the only path to a write.
- **For file/URL args in v1, fall back to paste-the-text gracefully.** Don't pretend paper-reader exists.
- **Topic shifts trigger a re-query**, not continuation — the cached block is for the OLD topic. New topic deserves fresh context.
- **The save prompt should feel natural, not nagging.** Use the heuristic in step 7.
- **Don't invoke /me, /audit, or other meta-skills from /loom-learn.** Stay in lane: explain + save.
- **If the cached `matched_concepts` is empty AND the user keeps engaging**, every 3-4 substantive turns soft-prompt them to /learn — that's how a cold topic eventually grows context.
