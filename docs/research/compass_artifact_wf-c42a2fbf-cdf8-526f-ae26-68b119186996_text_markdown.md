# Research Planner AI Agent: A Cross-Domain Knowledge Base

## TL;DR
- A "Research Planner" agent should encode a **staged pipeline**: (1) reframe the vague ask into a root problem using consulting/design-thinking elicitation (5 Whys, SCQA/issue trees, "How Might We", contextual inquiry's master-apprentice model); (2) select methods against the NN/g 3-axis framework (attitudinal vs. behavioral, qual vs. quant, context of use) driven by the research question and constraints; (3) target sources, draft protocols, recruit/screen participants, run quality control, synthesize via thematic analysis/affinity mapping/data-frame sensemaking, and (4) deliver via the Pyramid Principle with action titles.
- The highest-leverage, most encodable frameworks are **named and mature**: Barbara Minto's Pyramid Principle/SCQA, Braun & Clarke reflexive thematic analysis (6 phases — their 2006 *Qualitative Research in Psychology* paper has been cited 100,000–230,000 times and ranked the third most-cited scholarly paper of the 21st century per University of Auckland), Beyer & Holtzblatt contextual design, Gary Klein's data-frame theory of sensemaking, and the NN/g method-selection framework. These should be hard-coded as decision logic, not paraphrased as generic advice.
- Operational specifics differ by geography: globally, use platforms like User Interviews (6 million+ vetted participants), Respondent, Lyssna (690,000+ across 124 countries), and Ethnio with sub-5-minute screeners and ~10% no-show buffers; in **Noida/NCR/India**, use local agencies (Qualisys, Market Xcel, IMARC, FieldworkHub), the MRSI SEC/NCCS/ISEC socio-economic grid, incentives at ~0.2–0.4x US rates, vernacular moderators, and a 15–25% over-recruitment buffer.

## Key Findings

1. **Eliciting true objectives is a distinct discipline** — "elicitation" not "gathering" — because stakeholders cannot fully articulate what they need. The agent must default to distinguishing the stated ask ("better search") from the underlying need ("better discoverability").
2. **Method selection should be question-first, not habit-first.** The NN/g 3-dimensional framework plus practical constraints (timeline, sample size, budget, participant access) form a rubric encodable as branching logic.
3. **Tooling in 2025–2026 splits into three layers**: source/industry-intelligence databases (Statista, IBISWorld, Gartner, Euromonitor Passport, EMIS), web-scraping stacks (Bright Data, Octoparse, ScrapingBee, Scrapy, Firecrawl/Crawl4AI for AI workflows), and participant/ops platforms.
4. **Protocols are standardized artifacts**: surveys built to avoid six named bias types; interview guides built on the funnel technique with typed probes.
5. **Quality control has quantitative triggers**: speeder thresholds (e.g., <50% or <1/3 of median time per ESOMAR), straightlining, attention/trap questions, bot/honeypot detection, with recalibration thresholds (e.g., speeder flag >5%).
6. **Synthesis has a canonical toolkit**: Braun & Clarke thematic analysis, affinity mapping, grounded theory coding, and Klein's data-frame sensemaking loop.
7. **Deliverables follow consulting orthodoxy**: Pyramid Principle, action titles, MECE, ghost decks, one-message-per-slide, SCQA storyline.

## Details

### 1. Stakeholder Alignment & Scoping

**The core distinction — ask vs. need.** Requirements engineering deliberately uses the term *elicitation* rather than *gathering* to signal that "good requirements cannot just be collected from the customer" — stakeholders "have ideas, wants or needs floating in the back of their minds, but these may not be clear, even to themselves" (QRA Corp). Inaccurate requirements are cited as the primary reason for project failure by a large share of organizations. IDEO frames the same point via Gabe Kleinman's example: users say "we want better search," but what they need is "better discoverability, and that doesn't mean a better search bar."

**Encodable techniques:**
- **5 Whys (Sakichi Toyoda / Toyota Production System).** Iteratively ask "why" (~5 times) to move from symptom to root cause. Best practice: stay factual/evidence-based, involve stakeholders, focus on process not individuals, and do not stop after one or two whys. Useful as the agent's first-pass reframing loop on any vague brief.
- **SCQA / SCR (Barbara Minto, The Pyramid Principle).** Situation → Complication → Question → Answer. This doubles as a problem-definition tool: write the Situation and Complication to "get the framing of the problem correct" and look "beyond symptoms and identify the root cause" (StrategyU). BCG's variant is "approach-findings-implications." The agent can force the user to fill S+C+Q before accepting a research question.
- **Issue trees / SCQH.** Decompose the core question into MECE branches; hypotheses hang off the tree. Standard MBB strategy training.
- **Design-thinking framing.** IDEO's "How Might We" reframing (generate ~10 HMW variants to avoid fixating on one "right" problem), the Double Diamond (Discover→Define→Develop→Deliver, divergent/convergent), and the desirability/feasibility/viability/responsibility lens.
- **Contextual inquiry (Beyer & Holtzblatt, Contextual Design).** The **master-apprentice model**: the user is the master craftsman, the researcher the apprentice. Four principles — Context (observe in the natural environment), Partnership, Interpretation, Focus. Start with "show me…" / "tell me about…". This surfaces workarounds and tacit needs users would never volunteer in an interview.
- **Discovery workshops / brainstorming / focus groups / prototyping** as elicitation formats, with the researcher acting as facilitator managing stakeholder conflict and prioritization.

**Feasibility/scope assessment.** The agent should test each candidate brief against ISO/IEC/IEEE 29148's bar: requirements must be "necessary, unambiguous, verifiable." Overly broad topics should be narrowed via issue-tree decomposition and HMW reframing; the agent should flag scope that cannot be made measurable/testable.

### 2. Qualitative vs. Quantitative Methodology Selection

**Primary rubric — NN/g's 3-dimensional framework** (Christian Rohrer, Nielsen Norman Group), mapping 20 methods across:
- **Attitudinal vs. Behavioral** — "what people say" vs. "what people do" (often a wide gap).
- **Qualitative vs. Quantitative** — qual data comes from direct observation of behavior/attitudes; quant is acquired indirectly via an instrument (survey, analytics). Qual answers *why*; quant answers *what/how many/how widespread*.
- **Context of use** — natural/near-natural use, scripted, not using the product, or hybrid.
- Plus a time axis mapped to product phases: **Strategize → Execute → Assess**.

**Decision heuristics to encode:**
- Start from the research question, not the preferred method (Conveo: "Most UX teams choose qualitative methods by habit, not by question").
- **Qual** when exploring motivations/mental models, generating hypotheses, or investigating *why* — smaller samples, rich/contextual (interviews, focus groups, usability testing, field/diary studies, contextual inquiry).
- **Quant** when a pattern is already identified and you need to know how widespread it is or whether a change improved a metric — surveys, analytics, A/B tests, tree tests; requires clean data and adequate n for significance.
- **Constraint axes** (Conveo's practical framework): timeline, sample size, budget, participant availability determine whether research *actually happens* (e.g., a 4-week diary study won't fit a 2-week sprint).
- **Mixed methods** as default best practice — combine to get both the "what" and the "why."

### 3. Source Targeting & Tooling (2025–2026)

**Industry-intelligence / paywalled report sources** (where proprietary information lives):
- **Statista** — over 80,000 topics from more than 22,500 sources across 170 industries (some pages cite 1.5M+ statistics); ~20% from free public sources (World Bank, US Census), rest exclusive; exports to PNG/Excel/PPT.
- **IBISWorld** — structured, human-verified industry reports (50,000+ industries, 50+ countries); offers an **API** to pipe industry context into internal/AI tools.
- **Gartner** (IT/tech; Magic Quadrant, Hype Cycle, Cool Vendors), **Frost & Sullivan** (emerging tech), **Euromonitor Passport** (350+ markets, 207 countries), **EMIS** (emerging markets; clearinghouse for Allied Market Research, BMI, EIU, GlobalData, MarketLine, Mordor, Technavio, Oxford Economics), **eMarketer** (digital), **Mergent Intellect/First Research**, **BizMiner**, **PitchBook** (private markets), **FitchConnect** (formerly BMI).
- Access route note: many are university-library-gated; the agent should know these exist behind paywalls and plan for licensed access or API procurement.

**Web scraping tools/frameworks:**
- **Enterprise/managed & anti-bot:** Bright Data (scraping APIs + proxy infra; handles dynamic content and anti-bot at scale), Oxylabs (Web Scraper API, SERP/e-commerce), Zyte, Grepsr (fully managed, analysis-ready datasets), Apify.
- **API/developer:** ScrapingBee (headless browsers, proxy rotation, JS rendering, Fast Search SERP API), Firecrawl.
- **No-code/AI:** Octoparse (no scripting), Browse.AI (robot trainer, change detection/monitoring), Thunderbit (prompt-driven, marketplace sites).
- **Open-source:** Scrapy (Python, large crawls, pipelines), Crawlee (JS/TS, Playwright/Puppeteer), Crawl4AI (AI/RAG/agent workflows).
- The market is moving toward AI-adaptive scrapers that self-heal on layout changes (DesignRush cites large maintenance-effort reductions and accuracy gains from ML validation — vendor claims, treat as directional).

**Participant/research-ops platforms** (see §5): User Interviews, Respondent, Lyssna, Ethnio, TestingTime; QDA software (NVivo, Quirkos) for the analysis layer.

### 4. Research Protocol Drafting

**Survey design methodology:**
- **Match question type to goal.** Dichotomous (Yes/No, Agree/Disagree) for fast categorical data; Likert scales for attitudes (offer balanced scales and a middle option); open-ended for unprompted articulation; avoid Yes/No where nuance matters.
- **Six named biases to engineer out:** *Leading* ("Don't you agree our product is excellent?"), *Loaded* (built-in assumption), *Double-barreled* (two questions in one), *Acquiescence* (tendency to agree), *Social desirability* (over-reporting good behavior), and *Anchoring/framing/order* effects.
- **Structuring/ordering:** start easy; screeners and demographics logic (many practitioners place sensitive demographics at the *end*; note tension — SurveyMonkey/Typeform put screeners first but sensitive items last); group related items; save sensitive questions for after respondent investment; keep language simple, jargon-free; read aloud to test.
- **Validation practices:** third-party/neutral review of wording (Kantar, IntelliSurvey), pilot testing, "other/prefer not to answer" options.

**Interview scripting / guide design:**
- **Funnel technique (NN/g; Margaret Roller's 4-stage funnel).** Move broad→narrow: open-ended exploratory questions first, then progressively specific and closed questions, to avoid priming/bias. An interview guide is typically **5–8 open-ended questions**; full sessions often 45–90 min (optimal), degrading past 90.
- **Typed probes:** clarification, elaboration ("Can you tell me more?"), contrast, and process probes; continuation ("Then what happened?"), example ("Can you give an example?"), steering ("You mentioned that…"); plus non-verbal probes (silence, leaning in). Vary probes; don't overuse.
- **Question types:** experience/behavior, opinion/values, feeling, knowledge, sensory, background — sequenced with attention to temporality (past/present/future).
- **Standardization across interviewers:** a semi-structured guide (framework + room for emergent topics), annotated interviewer notes, pilot interviews, and version-controlled revision for an audit trail. The guide's deeper purpose is "maintaining clarity throughout" rather than rigid script adherence.

### 5. Recruitment & Scheduling Logistics

**Globally recognized best practices:**
- **Screener design:** mimic the mental checklist you'd use to handpick participants; put deal-breaker/disqualifier questions early; use open-ended questions to test articulation and screen out "professional participants"; never telegraph the desired answer; avoid vague Yes/No; keep it under 5 minutes; test with a colleague/dummy user.
- **Platforms:** **User Interviews** (vetted panel of over 6 million individuals — the site now states 7.5 million — with a fraud rate <0.6% and 22 integrated tools; ~$40/session + 50% of incentive as platform fee), **Respondent** (B2B/professional), **Lyssna** (690,000+ vetted participants across 124 countries, 395+ demographics/attributes to target, connects in 55 languages, average order fulfilled in ~30 minutes), **Ethnio** (research-ops recruiting/screening/scheduling/incentives), **TestingTime** (Europe). Full-service recruiting firms charge ~$100–150/participant plus incentives.
- **Incentives:** match compensation to time/complexity; IDIs/focus groups (60–120 min) typically $75–$150+; higher for hard-to-reach professionals ($200–$300 all-in). Don't over-incentivize such that you attract irrelevant participants.
- **No-show mitigation:** plan for a ~10% no-show buffer (User Interviews' illustrative rule: "if you need 20 completed sessions and expect a 10% no-show rate, recruit 22") — recruit backups from the start; schedule conveniently; confirm availability beforehand; send reminders; verify identity (LinkedIn/ID) to prevent incentive fraud. Roughly 40% of UX projects are delayed by inefficient recruitment.
- **Sample-size heuristics:** Jakob Nielsen's "Why You Only Need to Test with 5 Users" (NN/g, 2000) — five users uncover ~85% of usability problems, based on the Nielsen–Landauer model N(1−(1−L)^n) with L (single-user problem-discovery rate) averaging 31% across studied projects — but only if those 5 are valid representatives of the actual user base.

**Noida / NCR / India specifics:**
- **Named local agencies:** **Qualisys** (Noida-based qualitative specialist; regional-language associates for any Indian language), **Market Xcel** (offices in Noida, Delhi, Gurgaon + 8 other cities), **IMARC Group** (Noida HQ; end-to-end FGD services across 50+ cities), **FieldworkHub** (UK-HQ with India practice; advises consumer sessions run best in Hindi since English is spoken by ~10% of the population), **Majestic MRSS** (large qualitative facility provider with one-way-mirror suites and FocusVision streaming), **Cross-Tab** and **Internet Research Bureau** (Noida-based panels).
- **Socio-economic classification grid:** India uses the **SEC** system (ratified by MRSI, originally developed by IMRB International) and its successors **NCCS** (2011, MRSI + MRUC; chief-wage-earner education + durables owned; 12 segments A1–E3) and **ISEC** (announced 2024, uniquely factors in women's education). Recruiters still colloquially screen by "SEC A/B" / "NCCS A."
- **Incentives:** run at roughly **0.2–0.4x US rates** (CleverX 2026 rate guide). Indicative India FGD recruitment+incentive line items run ~INR 8,000–25,000 per group depending on tier (online vs. in-person Tier-1/Tier-2 vs. rural); full qual studies of 4–6 groups run ~INR 2–5 lakh all-inclusive; specialist audiences (HCPs, HNIs, C-suite) INR 8–20 lakh (IMARC — indicative, bundles recruitment with incentive).
- **Screening/cultural considerations:** "professional respondents" are a significant metro problem — mitigate with strict cross-agency exclusion (e.g., no FGD in past 6 months), articulation tests (open-ended screener questions assessing ability to express opinions), and database cross-checks. Use **vernacular moderators** (IMARC: "Never use a neutral moderator for a vernacular study"). Manage **social-desirability/aspirational answering** (projective techniques, individual written responses before group discussion — "Agreement in groups often masks private disagreement"), **gender dynamics** (same-gender groups and female moderators for women-targeted studies; exclude accompanying family members; in conservative markets women defer to men), and joint/family decision-making. Over-recruit **20–25%** (a 15–25% no-show rate is standard even with confirmed participants); confirm at 48 hrs and 4 hrs before, with WhatsApp location pins; account for metro traffic (schedule 9:30 rather than 9:00) and rural travel/power logistics.
- **Standards bodies:** **MRSI (Market Research Society of India)** runs a Professional Standards Committee (est. 2020) and, at an Extraordinary General Meeting on 2 December 2025, approved adoption of the **ICC/ESOMAR International Code on Market, Opinion and Social Research and Data Analytics 2025**, implemented from **1 April 2026** (the Code is recognised by 60+ associations across 50+ countries). Also relevant: ISO 20252 (MR process standard) and India's **DPDPA 2023** for participant data/consent.

### 6. Quality Control During Execution

**Survey/scraped data noise detection (quantitative triggers to encode):**
- **Speeders:** completion far below reasonable time. Thresholds in use: **<50% of median time** (panel standard) and **<1/3 of median time (ESOMAR standard)**. Recalibration trigger: if the speeder flag exceeds **5%**, re-evaluate the data and threshold (Kantar).
- **Straightlining:** identical answers down a grid/matrix. Caution (Kantar): apparent straightlining can be valid; the most egregious cheating is often *random* rather than straightline. A better attention signal is **logically inconsistent combinations** (e.g., agreeing it's "too hot" and "too cold").
- **Attention/trap questions (instructional manipulation checks):** static ("choose 'red'") or dynamic; e.g., "With which species do you identify?" → Human. Typically **remove respondents who fail 2 of 3** checks. Trap questions typically disqualify **15–30%** of respondents (GroupSolver).
- **Bot/fraud detection:** honeypots, CAPTCHAs, bot-detection flags, IP/geolocation/time-zone flags, duplicate detection.
- **Open-text quality:** gibberish, copy-paste, off-topic signals.
- **Outliers:** impossible values (e.g., "165 hours of TV/week"; "22 children").
- **Governance:** document every exclusion and its effect; do not delete speeders until data collection is complete (Qualtrics); distinguish random noise (averages out) from systematic contamination (biases results).

**Interview/qual noise & recalibration:** pilot interviews to catch confusing/leading questions; watch for a broken discussion guide; a fully automated, dynamically calibrated detection approach (no fixed benchmark) is emerging in top panels (per recent survey-methods literature). The agent should treat repeated off-target responses as a trigger to pause and revise screener/guide rather than push on.

### 7. Pattern Recognition & Synthesis

- **Reflexive Thematic Analysis (Braun & Clarke, 2006, *Using Thematic Analysis in Psychology*, Qualitative Research in Psychology 3(2):77–101; "reflexive" update).** Six phases: (1) familiarization, (2) generating initial codes (semantic or latent; inclusive early coding), (3) searching for themes, (4) reviewing themes (against codes and the full dataset; a "miscellaneous" bucket for unfit codes), (5) defining/naming themes, (6) writing up. Emphasizes the researcher's active role — themes are *constructed*, not "emergent." No codebook in reflexive TA; deductive ("theoretical") TA uses a pre-existing framework. Tooling: NVivo, Quirkos.
- **Grounded theory** (open→axial→selective coding, constant comparison, theoretical sampling to saturation) — use when the goal is to *build a theory* from the data, unlike TA which does not require theory-building.
- **Affinity mapping / affinity diagrams** — cluster observations/codes bottom-up into themes; the physical/visual counterpart to TA's theme-search phase (IDEO synthesis, "This is Service Design Thinking").
- **Data-Frame Theory of sensemaking (Gary Klein et al., 2006/2007).** "Sensemaking is the process of fitting data into a frame and fitting a frame around the data." Frames (stories, maps, scripts, schemata) define what counts as data; ~3–4 data elements anchor an initial frame; sensemaking ceases when data and frame align. Six activities: **Elaborating, Questioning, Comparing, Preserving, Reframing, Seeking.** Triggered by surprises/anomalies that break the current frame. This is the best model for an agent that must iteratively revise its interpretation as evidence accrues.
- **Foraging + sensemaking loops (Pirolli & Card)** — the information-foraging loop feeds the sensemaking loop; directly analogous to a research agent's search-then-synthesize cycle.
- **Cynefin (Kurtz & Snowden)** — sensemaking framework to classify the problem domain (clear/complicated/complex/chaotic) and match response; useful for the agent to decide how much structure a problem tolerates.

### 8. Deliverable Formatting & Translation

**Consulting orthodoxy (MBB) to encode:**
- **Pyramid Principle (Barbara Minto).** Think bottom-up (data→findings→answer) but communicate top-down (lead with the answer). State the conclusion first, then support it; the executive summary *is* the answer.
- **SCQA** to open executive summaries and recommendations.
- **Action titles (headline titles).** Every slide title is a full-sentence takeaway, not a topic label ("Q3 revenue grew 18%, driven by enterprise renewals" not "Q3 Revenue"). The **storyline/"titles test"/"ghost deck"**: reading only the titles top-to-bottom should convey the entire argument. Partners review decks this way.
- **MECE** structure for supporting points; **one message per slide** (if the title needs "and," split the slide); **the body exists to prove the title.**
- **Ghost deck first:** storyboard the logic before designing anything.
- **Signal-to-noise discipline & sourcing:** remove anything that doesn't prove the point; cite every number; end each exhibit with a "so what." Design restraint: limited palette (e.g., navy/white + one accent), one clean sans-serif, white space; the 60-second-per-slide absorption rule (McKinsey trains consultants to present each slide in ≤60 seconds).
- **Deck architecture:** title → executive summary (2–3 slides, stands alone) → core argument built slide-by-slide off the recommendation spine → appendix for detailed data. Typical strategy deck 15–30 slides.
- **Storytelling:** IDEO — "If you want people to care, tell them a story." Combine narrative tension (SCR) with evidence.

## Recommendations

**Stage 1 — Encode the reframing gate (do first).** Before the agent accepts any research question, require it to run 5 Whys + fill an SCQA (Situation/Complication/Question) and produce ≥3 "How Might We" reframes. Gate: the question must be "necessary, unambiguous, verifiable" (ISO 29148). If not, loop back. Benchmark to change approach: if the stakeholder rejects the reframed question twice, switch to a contextual-inquiry/observation step rather than more questioning.

**Stage 2 — Encode method selection as a decision tree.** Inputs: research question type (why vs. how-many), product phase (strategize/execute/assess), and the four constraints (timeline, sample, budget, access). Output: a qual/quant/mixed recommendation mapped to specific NN/g methods. Default to mixed methods when time/budget allow.

**Stage 3 — Source & tooling selection.** Route by need: licensed industry databases (Statista/IBISWorld/Gartner/Passport/EMIS) for market sizing and proprietary reports; scraping stack chosen by technical context (Bright Data/Oxylabs for anti-bot scale; ScrapingBee/Firecrawl for API simplicity; Scrapy/Crawl4AI for custom/AI pipelines; Octoparse/Browse.AI for no-code). Always check robots/ToS and legal compliance before scraping.

**Stage 4 — Protocol drafting.** Auto-generate survey drafts with a built-in bias linter (flag leading/loaded/double-barreled/absolute wording) and enforce funnel-ordered interview guides (5–8 open questions, typed probes, semi-structured). Require a pilot before fielding.

**Stage 5 — Recruitment.** Choose channel by audience and geography: global platforms (User Interviews/Respondent/Lyssna/Ethnio) with sub-5-min screeners and ~10% no-show buffers; in India/NCR, engage named local agencies, apply SEC/NCCS/ISEC quotas, vernacular moderators, 0.2–0.4x incentive scaling, and 20–25% over-recruitment. Always include articulation-test screener questions and identity verification.

**Stage 6 — Live QC with kill/recalibrate triggers.** Instrument: speeder (<1/3 median, ESOMAR), straightlining + logical-inconsistency checks, 3 attention checks (exclude on 2 fails), bot/honeypot/IP flags. Recalibration threshold: if speeder flag >5%, or if disqualification rate >~30%, or if incoming data is off-target, **pause and revise** the screener/instrument rather than continue. Document all exclusions.

**Stage 7 — Synthesis.** Default to Braun & Clarke 6-phase TA (with affinity mapping for clustering); escalate to grounded theory when a theory/model is the deliverable. Run Klein's data-frame loop explicitly: state the current frame, seek disconfirming data, and reframe on anomalies.

**Stage 8 — Deliverable.** Force a ghost deck (titles-only storyline) approval before design; enforce action titles, one-message-per-slide, MECE, source lines, and a stand-alone executive summary. Tailor format to audience (whitepaper vs. exec deck), leading with the answer.

## Caveats
- **Source quality varies.** Many tool rankings (DesignRush, ScrapingBee, Firecrawl, Gumloop) and slide-design guides (ChatSlide, Gamma, Deckary, A1 Slides) are vendor/marketing pages with commercial incentives; their efficiency/accuracy claims are directional, not audited. Treat named tools as a current-market map, not an endorsement.
- **India cost/incentive figures** are vendor-published indicative ranges (IMARC, Merren, CleverX), often bundling recruitment with incentive; a clean per-respondent INR honorarium was not isolable. Verify against a live quote.
- **Contested/evolving practices:** demographic-question placement (start vs. end) and straightlining-as-noise are genuinely debated; the agent should treat these as configurable, not fixed. ISEC adoption is recent (2024) and still rolling out; "SEC" remains colloquial.
- **The 5-user rule and no-show buffers** are heuristics tied to usability-testing contexts (the 5-user rule assumes L≈31% single-user discovery); they should not be over-generalized to all study types. The specific "~11% no-show" figure often attributed to NN/g could not be independently confirmed; a ~10% planning buffer (per User Interviews) is the safer encoded default.
- This knowledge base synthesizes frameworks as of August 2026; tool landscapes (especially AI scraping and recruitment platforms) change fast and should be re-validated periodically.