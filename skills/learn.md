---
name: learn
description: Extract what the user demonstrated they know from the recent conversation and persist it to the loom user model. Use when the user types /learn, /learn N (last N turns), or asks to "save what we covered."
---

# /learn — capture user-state signals from recent chat

## The principle (do not violate)

Loom models **the user, not the world**. From the recent chat, extract only what the USER demonstrated:

- **Analogies** they used, or that visibly landed for them
- **Things they explained back** correctly (depth signal)
- **Things they were confused about** (log a Confusion + apply a negative delta)
- **Vocabulary** they coined, or terms to which they attached a personal meaning
- **Mental frames** they reached for (recurring patterns of reasoning)
- **Preferences** they expressed (e.g. "I prefer code-first")

Do **NOT** extract:

- Definitions of concepts (the LLM already knows them; storing them duplicates knowledge and rots)
- Topic content or world facts
- "Topics that were mentioned" without the user actively engaging
- Things the user merely heard you say without responding to

If you're unsure whether something is user state or topic content, **drop it.** Better an empty payload than a polluted one. The graph's value is its precision.

## Mastery delta rubric — anchor every signal to one of these

| Evidence                                          | Delta | Depth observed |
|---------------------------------------------------|-------|----------------|
| Saw the term, didn't engage                       | +0.05 | —              |
| Discussed at surface level                        | +0.15 | RECOGNIZE      |
| Explained it back accurately when asked           | +0.30 | EXPLAIN        |
| Explained without prompting, or taught it back    | +0.50 | TEACH          |
| Got it wrong / showed confusion                   | -0.20 | — (also log a Confusion node) |

Pick the strongest applicable row per concept. Don't average across signals — emit one signal per distinct piece of evidence if there are several.

## Steps

### 1. Pick the chat range

Default: last 20 turns of the conversation. If the user typed `/learn N`, use the last N turns. If they wrote something like `/learn since transformers`, use semantic judgment.

### 2. Extract signals following the principle and rubric

Build a structured payload:

```json
{
  "episode": {
    "source": "chat_chunk",
    "title": "<brief topic summary, ~5 words>",
    "summary": "<one-liner of what came up>"
  },
  "concepts":    [{ "name": "...", "user_summary": "...", "initial_mastery": 0.30, "initial_depth": "RECOGNIZE" }],
  "analogies":   [{ "description": "...", "from_concept": "...", "to_concept": "...", "strength": 0.7 }],
  "signals":     [{ "concept": "...", "evidence": "...", "delta": 0.30, "depth_observed": "EXPLAIN" }],
  "edges":       [{ "type": "PREREQUISITE_OF", "from": { "label": "ConceptKnown", "name": "..." }, "to": { "label": "ConceptKnown", "name": "..." } }]
}
```

For new concepts the user is just starting on, use `initial_mastery` from the rubric and the corresponding `initial_depth`. For concepts that may already exist, prefer to leave `initial_mastery`/`initial_depth` off and rely on `signals` to drive the mastery change.

### 3. Show the preview to the user

Format as a compact summary (NOT raw JSON). Example:

```
Proposed signals (last 20 turns):

Concepts
  [NEW]   Knowledge Graph        → mastery 0.30, depth RECOGNIZE
  [SEED]  Cypher                 → mastery 0.15
  [MERGE] Neo4j                  → no property changes

Analogies
  [NEW]   "wikipedia with typed links" — links Knowledge Graph ↔ Neo4j

Signals (mastery deltas)
  Neo4j   +0.30   (EXPLAIN)   "explained transactions back to me"
  Cypher  +0.15   (RECOGNIZE) "asked about MATCH syntax"

Edges
  PREREQUISITE_OF: Knowledge Graph → Cypher

Episode: chat_chunk "graph databases — second pass"

Save? (yes / no / edit)
```

If the user says **no**, abort and report nothing was written.
If they say **edit**, take their changes and re-show the preview.

### 4. Call the loom MCP tool `update_user_model` with the payload

Pass the full payload as the tool's arguments.

### 5. Handle `needs_disambiguation` inline

If any concept in the response comes back as `{ status: "needs_disambiguation", candidates: [...] }`, **pause** and show the candidates with their existing summaries:

```
"Cypher" is close to existing concepts in your graph:

  • Cypher (cosine 0.87)
      "query language for graph databases"
  • Cypher Suite (cosine 0.82)
      "the cipher utilities you wrote for the Matrix project"

Merge into which? Reply with the name, or 'new' to create separately.
```

Take the user's pick. Re-call `update_user_model` with just the affected concept(s), passing either:
- `merge_into_id: "<the chosen existing UUID>"`, or
- `force_new: true`

### 6. Report final status in 1–3 lines

```
Saved. 2 created, 1 merged, 1 disambiguated → merged, 3 signals applied.
```

## Rules

- **Never call `update_user_model` without showing the preview first.** The model is precious.
- **Episode `source` is always `chat_chunk` for /learn.** Other skills use other sources (/onboard → `onboarding`, /correct → `correction`).
- **Title and summary on the episode** are how future-you finds where a belief came from. Make them descriptive (~5 words and ~1 sentence respectively).
- **If extraction yields nothing**, say so explicitly:
  ```
  No clear user-state signals in the last 20 turns. The chat was mostly topic content / definitions — not things you demonstrated. Try `/learn 50` for a wider range, or capture later when you've engaged more directly.
  ```
- **Don't call any other loom tool from /learn** — no `query_user_model`, no `correct_user_model`. Pure ingest path.
- **Confusions are signals too**: when you log a Confusion, also emit a -0.20 signal on the related concept and set `depth_observed = null`.
