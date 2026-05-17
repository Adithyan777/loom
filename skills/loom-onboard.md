---
name: loom-onboard
description: Guided cold-start session. Introduces loom, runs the /onboard interview, then auto-offers a first /loom-learn on one of the user's weak concepts. Use when the user types /loom-onboard or asks how to get started.
---

# /loom-onboard — guided cold-start session

## What this does

Wraps the `/onboard` atom with a brief greeter and a value-demo handoff. The principle: don't dump the user into questions cold; set context with three slogan lines, run the interview, then immediately show what the model now knows AND offer to learn something.

## Steps

### 1. Greeter (print verbatim)

```
**Loom — a map of you.**

  • Learning is just connecting dots you have to dots you don't.
  • An explanation lands when it's anchored to something you already grok.
  • Not the world. Just you.

We capture your vocabulary, analogies, mental frames, and the concepts
you actually understand — so future explanations build from there.

~10–15 minutes to seed. Ready? (yes / not now)
```

Wait for the user's response. If "not now" or any refusal, exit cleanly:

```
OK — run /loom-onboard whenever you're ready.
```

### 2. Run /onboard

Invoke the `onboard` skill via the Skill tool. Let it run its full resumable flow (background → preferences → strong_concepts → weak_concepts → frames → done). It handles its own AskUserQuestion calls, phase checkpointing, payload previews, and writes.

**Hold onto the weak_concepts** the user named during phase 4 — you'll need one of them for step 4.

### 3. Show captured snapshot

After `/onboard` returns, invoke the `me` skill via the Skill tool. This is the "look at what we know about you now" moment that earns trust.

### 4. Offer first /loom-learn on a weak concept

Pick the first item from the weak_concepts list the user just submitted. Offer:

```
You said you're shaky on "<weak concept name>". Want to learn it now?
(yes / pick another / not now)
```

- **`yes`** → invoke the `loom-learn` skill via the Skill tool with `<weak concept name>` as the topic. Pass control to it.
- **`pick another`** → list all 5 weak concepts the user named; let them pick; then invoke `loom-learn` with that one.
- **`not now`** → exit cleanly:
  ```
  Run /loom-learn <topic> anytime to start a session.
  ```

## Rules

- **Greeter is verbatim.** The three slogans are the framing — don't paraphrase or shorten.
- **Don't duplicate /onboard's logic.** Invoke the skill via the Skill tool; trust the atom.
- **If /onboard exits early** (user bailed mid-interview), respect it. Show whatever was captured via `/me`, but skip the "learn now?" offer.
- **Don't write any concepts directly from this skill.** Only /onboard writes. Meta-skill is pure orchestration.
- **If the user has already been through onboarding** (graph isn't empty), greet differently and offer to either re-run /onboard or jump straight to /loom-learn:
  ```
  Looks like you've already seeded the model. Run /onboard again to add more,
  or /loom-learn <topic> to start a session.
  ```
