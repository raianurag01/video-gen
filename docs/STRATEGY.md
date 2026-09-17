# Video Gen — Product Strategy

> Positioning: **Accurate educational explainer video generator for YouTube** — 16:9 explainers
> plus 9:16 short-form cuts. Research a topic, write a script with claims checked against the
> sources, add voice, render an MP4.

---

## Phases

### Phase 1 — Run your own educational channel

Use the tool to produce and publish explainer videos on a single owner-operated
YouTube channel. Every video goes through the full pipeline (research → verified
script → voice → render). The channel is the proving ground: if the tool can't
reliably produce publishable, factually accurate explainers here, it can't do it
for anyone else.

**Go / no-go thresholds (Phase 1 → Phase 2):**

| Metric | Target | Current |
|---|---|---|
| Maximum hours per publishable video | `TODO(owner): number` | unmeasured |
| Published factual corrections | 0 | unmeasured |
| Minimum average % viewed (YouTube Analytics) | `TODO(owner): number` | unmeasured |
| Cost per rendered minute vs. ledger | ≤ `TODO(owner): number` | unmeasured |

All four must be met over a rolling window of at least 5 published videos before
moving to Phase 2.

### Phase 2 — Paid explainers for 3–5 educators

Take on a small number (3–5) of paying educator clients. They supply the topic
or research material; you run the pipeline and deliver finished MP4s. This phase
validates willingness to pay and surfaces the gaps between "works for me" and
"works for a client."

### Phase 3 — Thin SaaS or sell the asset

Either wrap the tool in a minimal self-serve UI (thin SaaS) or sell the IP
outright. Decision depends on Phase 2 signal: if clients want to run it
themselves, SaaS; if they just want deliverables, the tool is more valuable as a
production asset than a product.

---

## Parked list

The following capabilities exist in the codebase but are **not on the active
path**. They are parked until explicitly unparked by a named requester with a
stated use case.

| Capability | Status | Why parked |
|---|---|---|
| Topic pipeline (`src/pipeline/topicPipeline.ts`) | Experiment | Untested in production; no proven need yet. |
| Presenter style (HeyGen avatar) | Built | Requires external API, not needed for explainer path. |
| Lip-sync (Sync.so) | Built | Same — not needed for educational explainers. |

---

## Operating rule

> **No new video style, AI vendor, or pipeline without a named requester.**
>
> Every addition costs maintenance forever. Before adding anything, name the
> person who asked for it and the specific video they need it for. "It might be
> useful" is not a requester.

---

## Breadth freeze

As of this commit, the following are frozen:

- No new `StyleType` values beyond `presenter | whiteboard | typography | stock_footage | photo_story`.
- No new AI vendor integrations.
- No new pipeline modules.
- The topic pipeline (`src/pipeline/topicPipeline.ts`) is not extended.

This freeze holds until Phase 1 thresholds are met.
