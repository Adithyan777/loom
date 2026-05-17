# Loom

A Claude Code plugin that maintains a personal user model so explanations from the LLM land cleanly in this specific user's mind.

## Core principle — do not drift from this

**The graph models the USER, not the world.**

The LLM already contains the world's knowledge. Loom's job is to model the *user*:

- Concepts they understand (in their own words, with mastery)
- Analogies that work for them (and ones to avoid)
- Mental frames they habitually use
- Vocabulary they actually employ
- How they prefer ideas presented (code-first vs intuition-first, formal vs informal, dense vs scaffolded)
- Past confusions and how they were resolved

What loom does **not** store: definitions, topic content, taxonomies, paper text, world knowledge. That's the LLM's job. Storing it duplicates the model's knowledge and rots.

## How it gets used

Every explanation flow is two steps:
1. Query the user model — "what does this user know that's relevant to topic T, and how do they think?"
2. Generate the explanation grounded in that context — anchor new ideas to known ones, use their vocabulary, skip what they've mastered, avoid analogies that haven't worked before.

## Stack

- Neo4j in Docker — storage
- Custom MCP server — exposes user-model read/write operations
- Skills (`/learn`, `/explain`, `/me`, `/correct`, `/review`) — user-facing commands
- Specialized agents (user-modeler, me-prober, explainer) — isolate heavy steps
- Extraction happens **in-band** in Claude Code — no second extraction LLM
