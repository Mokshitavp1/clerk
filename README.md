# Clerk — Legal Retrieval Assistant

Clerk is a local-first research workspace for lawyers and legal researchers working with a defined set of case documents. It extracts page text from PDFs, retrieves relevant passages, and drafts a memorandum that links back to the case and page it used. It is a research aid, not legal advice or a substitute for checking the original authority.

## The core contract

- **Citations are shown with an answer only after verification.** The `Sources:` footer and source-inspector links are emitted only for verified output, and each cited case/page must match a retrieved passage.
- **No support means no answer.** If nothing clears the relevance threshold, or a draft still fails verification after one retry, Clerk returns: `No verified answer could be found in the uploaded documents for this question.`
- **Deep mode can return verified sections only.** It analyzes shortlisted cases separately and combines only sections that pass verification; if none pass, it returns the same no-answer message.

## How it works

```mermaid
flowchart TD
    U[Question in the web app] --> R1[Stage 1: rank indexed cases]
    DB[(Local JSON index<br/>case records and page chunks)] --> R1
    R1 --> G{Top case score at least 0.40?}
    G -- No --> N[INSUFFICIENT<br/>return no-verified-answer message]
    G -- Yes --> M{Selected mode}
    M -- FAST --> F[Stage 2: rank chunks<br/>top case, up to 4 chunks]
    M -- AUTO --> A{Top-two score margin<br/>at most 0.10?}
    M -- DEEP THINKING --> D[Stage 2: up to 3 cases<br/>top 2 chunks per case]
    A -- No --> F
    A -- Yes --> D
    F --> C[Generate draft from retrieved text]
    D --> C
    C --> L[Local Ollama model<br/>or extractive fallback]
    L --> V[Verify citations, body length,<br/>and claim support]
    V --> P{All required checks pass?}
    P -- Yes --> O[VERIFIED memorandum<br/>with Sources footer]
    P -- No --> T{One retry available<br/>within time budget?}
    T -- Yes --> C
    T -- No --> N
```

### Retrieval

PDF text is extracted in the browser with PDF.js and sent to the local server. Documents are split into page-aware chunks of up to 200 words with 25 words of overlap. Clerk ranks cases and then passages using a hybrid of BM25 keyword scoring and an in-process legal-concept/hash vectorizer. Candidates below a 0.40 relevance score are excluded.

FAST uses the leading case and up to four relevant chunks. DEEP THINKING considers up to three relevant cases independently and uses up to two chunks per case. AUTO routes to deep analysis when the two leading case scores are within 0.10; otherwise it uses FAST. The optional reranking switch applies a small phrase-match boost; it is not a separately hosted reranker model.

**Implementation note:** despite some internal names and UI labels, the current index is a JSON file at `data/chroma_db/collections.json`, not a ChromaDB server. The semantic feature vector is computed by local project code; retrieval does not currently call a BGE embedding model.

### Generation and verification

With Ollama available, Clerk drafts and checks answers using the configured local model (default `qwen2.5:7b-instruct`). If Ollama is unavailable, generation falls back to extractive text and the groundedness check falls back to a deterministic token-overlap heuristic.

The verifier has three gates:

1. **Citation match:** the draft must include a `Sources:` footer, and each `Case_Name, Page X` pair must match a case and page in the retrieved chunks.
2. **Minimum body length:** the answer body must contain at least 15 words.
3. **Groundedness:** Ollama is asked to assess whether factual claims are supported by the retrieved excerpts. If that check cannot return a usable result, the fallback checks sentence-token overlap against those excerpts; it passes only when at least one substantive sentence is supported and none are flagged unsupported.

If a generated draft fails a gate, Clerk retries generation and verification once, subject to its time budgets. An answer and its `Sources:` footer are only returned as verified if the applicable checks pass. These are safeguards, not proof that a legal interpretation is correct: the citation check confirms presence in the indexed text, not authenticity against an official reporter, and the fallback groundedness check is lexical rather than semantic.

## Limitations and evaluation

- **The sample dossier is not an authoritative law database.** The five bundled entries are in-source sample text and selected case passages, not complete, independently validated copies of judgments. Upload and check the source documents you actually rely on.
- **Scanned PDFs are not OCRed.** Text extraction depends on text being available in the PDF; image-only pages may be missed or produce unusable text.
- **Retrieval is heuristic.** The local concept/hash vectorizer and BM25 scoring can miss relevant passages or rank weak matches. The 0.40 threshold can also reject a relevant authority.
- **Verification is not a legal evaluation suite.** The LLM judge can miss errors or accept unsupported claims; token overlap is an even weaker fallback. The repository has no gold-labeled benchmark or `npm test` script, so a `VERIFIED` status is not a legal correctness guarantee.
- **Latency can be significant.** Ollama generation and verification run locally and depend on the machine and model. In one smoke check on 2026-12-11, a FAST Section 74 query passed verification in 154,346 ms; that is one observation, not a benchmark. The default generation and verifier timeouts are each 120 seconds; retries and multi-case mode can add more time.
- **Treat the server and index as sensitive.** The server listens on `0.0.0.0:3000` and has no authentication. Extracted document text is persisted as plain JSON in `data/chroma_db/collections.json` (a tracked file in this repository). Do not expose the server to untrusted networks or commit confidential case material. The page also loads fonts from Google Fonts.
- **The production bundle is sizeable.** `npm run build` succeeds, but Vite currently warns that the main JavaScript chunk exceeds 500 kB.

Local smoke checks performed while updating this README: the server reported five indexed cases and a connected local Ollama model; a supported query returned `VERIFIED` with two matched citations and no retry; an unrelated unsupported query returned `INSUFFICIENT` with the exact no-answer message in 8 ms. These checks exercise the live path but are not a substitute for a maintained evaluation set.

## Setup

### Requirements

- Node.js `^20.19.0` or `>=22.12.0`
- npm
- Ollama is optional, but recommended for model-based generation and groundedness checks

### Run the app

From the repository root:

```sh
npm ci
npm run dev
```

Open [http://localhost:3000](http://localhost:3000). The app includes a sample dossier; use the sidebar to restore it or upload PDFs.

For local model-backed answers, install [Ollama](https://ollama.com/), start it if it is not already running, and pull the default model:

```sh
ollama serve
ollama pull qwen2.5:7b-instruct
```

The server reads optional settings from `.env`. Copy `.env.example` to `.env` and edit it if you want to change the defaults:

| Variable | Default | Description |
| --- | --- | --- |
| `OLLAMA_BASE_URL` | `http://127.0.0.1:11434` | Ollama server URL |
| `OLLAMA_MODEL` | `qwen2.5:7b-instruct` | Model used for generation and verification |
| `OLLAMA_SUMMARY_TIMEOUT_SECONDS` | `60` | Case-summary generation timeout |
| `OLLAMA_QUERY_TIMEOUT_SECONDS` | `120` | Answer generation timeout |
| `OLLAMA_VERIFIER_TIMEOUT_SECONDS` | `120` | Groundedness-check timeout |

Without Ollama, the app still starts and can use its deterministic fallbacks, but answer quality and verification strength are reduced.

## Project commands

```sh
npm run lint   # Type-check with TypeScript
npm run build  # Build the frontend
npm start      # Start the Express app server
```

The server listens on port `3000`. To serve the built frontend through Express, run `npm run build` first and set `NODE_ENV=production` before `npm start`.
