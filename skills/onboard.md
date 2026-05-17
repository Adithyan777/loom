---
name: onboard
description: Cold-start adaptive interview to seed the loom user model with preferences, background, and the user's strongest and weakest concepts. Use when the user types /onboard, /me shows empty, or the user asks "how do I get started."
---

# /onboard — adaptive interview to seed the user model

## What this does

When the graph is empty, /explain has nothing to personalize against and /me has nothing to show. This skill runs a brief interview (target: 10–15 minutes) and writes the answers to the graph as the first signal.

**Resumable**: if interrupted, /onboard picks up where it left off using a Preference dimension named `onboard_phase`.

## Phases (run in order, checkpoint between each)

1. **background** — domain, current role, what the user is working on now (free-form, doesn't write concepts yet)
2. **preferences** — explanation_style, depth_preference, formality (use AskUserQuestion)
3. **strong_concepts** — 5 things the user understands deeply (free-form + user summary per concept)
4. **weak_concepts** — 5 things the user is shaky on or curious about (free-form + Confusion per concept)
5. **frames** — (optional) recurring patterns of reasoning the user uses
6. **done** — flush + set `onboard_phase=complete`

## Steps

### 1. Detect resume state

Call `get_user_summary`. Check `preferences.onboard_phase`:
- Absent or `background`: start at phase 1.
- `preferences`, `strong_concepts`, `weak_concepts`, `frames`: greet "picking up at <phase>" and jump there.
- `complete`: ask "you've already onboarded — re-run anyway?" yes/no.

### 2. Phase: background (free-form, no graph writes)

Ask 2–3 free-form questions. Notes only — informs later phases.

Example:
- "What domains do you work in most? (programming, ML, math, design, biology, …)"
- "What are you currently building or learning?"
- "What kind of explanations have *not* worked for you in the past?"

After answers, call `correct_user_model`:
```
action: set_preference
target: { dimension: 'onboard_phase' }
value:  { value: 'preferences', confidence: 1.0 }
reason: 'onboard: completed background phase'
```

### 3. Phase: preferences (AskUserQuestion, discrete options)

Use the **AskUserQuestion tool** (not free-form) for each. Recommended set:

- `explanation_style`: **code-first** / **math-first** / **intuition-first** / **visual**
- `depth_preference`: **scaffolded** (build up step by step) / **dense** (assume background, go deep)
- `formality`: **casual** / **formal**

For each answer, call `correct_user_model` with `action: set_preference`, the chosen dimension/value, confidence 0.85, reason "onboard: user picked X".

Advance `onboard_phase = strong_concepts`.

### 4. Phase: strong_concepts (free-form, bounded)

Ask: "Name 5 things you understand deeply enough that you could teach them. One per line."

For each, ask one follow-up: "In a sentence, how would you describe <X> to someone who knows nothing about it?" Capture verbatim into `user_summary`.

Build a payload of 5 ConceptKnown entries with:
- `initial_mastery: 0.6`
- `initial_depth: 'EXPLAIN'`
- `user_summary`: the user's exact words
- `type_hint`: optional, only if obvious

Episode: `source: 'onboarding'`, `title: 'onboard: strong concepts'`, `summary: <comma-separated names>`.

Preview the payload (compact, like /learn). Confirm. Call `update_user_model`. Handle any `needs_disambiguation` inline.

Advance `onboard_phase = weak_concepts`.

### 5. Phase: weak_concepts (free-form)

Ask: "Name 5 things you're shaky on or curious to learn — things you'd want personalized explanations for."

For each, ask: "In one line, what makes it confusing for you right now?" — becomes a `Confusion` entry with `status: 'open'`.

Build a payload:
- 5 ConceptKnown with `initial_mastery: 0.1`, `initial_depth: 'RECOGNIZE'`, `user_summary` from the user's words
- 5 Confusion entries with `what_went_wrong` = the user's confusion line, `status: 'open'`, `related_concept` = the concept name

Episode: `source: 'onboarding'`, `title: 'onboard: weak concepts'`.

Preview, confirm, write.

Advance `onboard_phase = frames`.

### 6. Phase: frames (optional, skippable)

Ask: "Do you have a habit of thinking about systems in a particular way? E.g., 'I always reason about web apps through the request lifecycle,' or 'I model everything as state machines.' If yes, name 1–3."

If the user has any, write them as MentalFrame entries:
- `name`: a short phrase
- `description`: the user's full explanation
- `examples`: array of 0–3 examples if they offered them

If they pass, just advance with no writes.

Advance `onboard_phase = done`.

### 7. Wrap up

Remind the user: "That's onboarding done. Run `/me` to see the snapshot — and `/correct` anything that's wrong."

## Rules

- **Resumable is a hard requirement.** Always read `onboard_phase` first; never restart from scratch unless the user explicitly asks.
- **Prefer AskUserQuestion for preferences/discrete choices.** Multiple-choice gives cleaner signal than free-form parsing.
- **Use free-form for depth probing** (strong/weak concept summaries, confusion text, frame descriptions). The user's exact text IS the signal.
- **Episode source is always `onboarding`.**
- **Strong concepts default to mastery 0.6 EXPLAIN; weak concepts 0.1 RECOGNIZE.** These are self-reports — don't overstate.
- **Show preview before bulk writes.** Same pattern as /learn.
- **Checkpoint between every phase** so a mid-interview crash doesn't lose progress.
- **Target ~10–15 minutes of user time.** If they want to go deeper, fine; don't force length.
- **Don't query /explain or /learn during onboard.** Keep the interview self-contained.
- **If the user pushes back on a question** ("I don't want to answer that"), skip without penalty and continue.
