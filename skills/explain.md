---
name: explain
description: Personalized explanation of a topic, anchored to what the user already knows. Use when the user types /explain <topic>, asks "explain X to me," or says "I don't understand X."
---

# /explain — personalized explanation grounded in what the user knows

## What this does

Loom knows what concepts the user already understands, what analogies work for them, what their preferred explanation style is, and what they've been confused about in the past. This skill uses that to write an explanation that *lands* — anchoring new ideas to known ones, using their vocabulary, skipping what they've already mastered, avoiding analogies that have hurt them before.

**Read-only. Doesn't write to the graph.** If the user wants to capture what they learned from the explanation, they run /learn after.

## Steps

1. **Parse the topic** from the user's input.

2. **Call `query_user_model`** with the topic. You get back: matched_concepts, related_concepts, related_edges, analogies_user_uses, prior_confusions, frames, preferences, summary.

3. **If matched_concepts is empty**: write a generic explanation, prefixed with the cold-case note (below). Skip personalization planning.

4. **Otherwise, plan the explanation**:
   - **Skip what's mastered**: any concept with `depth == TEACH` and `mastery > 0.9` doesn't need re-explanation. Reference it briefly; don't unpack it.
   - **Anchor to known**: pick 1–3 concepts the user knows at `depth >= EXPLAIN` and `mastery >= 0.4`. These become explicit anchors.
   - **Use the user's analogies**: if any item in `analogies_user_uses` connects the topic to a known concept, lean on it.
   - **Respect preferences**: read `preferences.explanation_style` (code-first / math-first / intuition-first / visual / etc.) and shape the body in that mode.
   - **Avoid prior confusions**: scan `prior_confusions`; do not repeat analogies or frames that previously confused the user. If a relevant Confusion is `status=open`, address it directly.

5. **Write the explanation** in this structure:
   - **Anchor (1–2 lines)**: explicit reference to a known concept. Example:
     > Since you already know matrix multiplication well (mastery 0.85, EXPLAIN), think of attention as a way to compute weighted dot products at scale.
   - **Bridge**: how the new idea connects to the anchor(s).
   - **Main**: the explanation itself, in the preferred style.
   - **Wrap-up (1–2 lines)**: terse summary. Optionally: "Run /learn if this stuck so I can update your model."

6. **Adaptive length**: short topics get short explanations. Don't pad. If the user asks for more depth ("more"/"deeper"), expand the part they asked about.

## Cold-case prefix

If `matched_concepts` is empty, prefix the response with exactly:

```
No prior context found for <topic>. Here's a baseline explanation —
run /learn after if any of it stuck.
```

Then write a generic explanation in the user's preferred style if any preferences exist, else default neutral.

## Rules

- **Never call `update_user_model` or `correct_user_model`.** /explain is strictly read-only.
- **Transparency over polish**: explicit "since you already know X" anchors are required even though slightly verbose. The user must be able to see what the personalization is doing — otherwise they can't catch a wrong anchor.
- **Use names, not IDs.** No node UUIDs in user-facing output.
- **Show mastery values inline only when anchoring**: `(mastery 0.82, EXPLAIN)` attached to the anchor concept. Don't list them elsewhere.
- **If a concept appears in both `matched_concepts` and `prior_confusions`**, treat it as fragile — anchor cautiously and prefer a different bridge.
- **Don't infer concepts that aren't in the graph as "known."** If the read response doesn't surface X for this user, you don't know X for them — don't pretend.
- **Skip the "/learn" wrap-up hint** if matched_concepts already shows full mastery (TEACH, > 0.9) — nothing to capture.
- **Don't auto-extract or seed** anything from the explanation back into the graph. That's /learn's job, run explicitly.
