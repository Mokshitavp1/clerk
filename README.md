# Clerk ⚖️

**Clerk is a legal-research assistant for a supplied case corpus: it returns a memorandum with case-and-page sources only when its verification checks pass; otherwise it declines to answer.**

## Who it is for

Clerk is intended for lawyers and legal researchers reviewing a defined set of documents. It helps turn a question about those documents into a draft research memorandum and lets the reader inspect the indexed page text behind its sources. It is a research aid, not legal advice.

## The problem

Research across a collection of judgments requires more than a plausible answer: the reader needs to trace the answer back to the material being reviewed. Clerk is designed to prefer an explicit no-answer result over returning an answer that fails its retrieval or verification checks. Its checks are guardrails, not a guarantee of legal correctness.

## What Clerk does

- Accepts PDF uploads, extracts page text in the browser, and indexes the extracted text locally.
- Searches the current index in FAST, DEEP THINKING, or AUTO mode.
- Produces a draft memorandum with a `Sources:` footer containing case and page references; the UI can open the corresponding indexed passages.
- Returns **“No verified answer could be found in the uploaded documents for this question.”** when retrieval finds no sufficiently relevant material or a generated answer fails verification.

The source footer points to retrieved case/page passages; it is not a separate pinpoint citation for every sentence.

## How it works

```mermaid
flowchart TD
    PDF[PDF upload] --> PARSE[Browser PDF.js text extraction]
    PARSE --> CHUNK[Page-aware chunking]
    CHUNK --> STORE[(Local JSON index)]

    Q[Question] --> CASES[Stage 1: rank cases]
    STORE --> CASES
    CASES --> FLOOR{Top case score >= 0.40?}
    FLOOR -- No --> NO[INSUFFICIENT<br/>No verified answer]
    FLOOR -- Yes --> MODE{FAST, DEEP THINKING, or AUTO}
    MODE -- FAST --> FAST[Top case<br/>up to 4 passing chunks]
    MODE -- DEEP THINKING --> DEEP[Up to 3 cases<br/>up to 2 passing chunks per case]
    MODE -- AUTO --> ROUTE{Second case >= 0.40<br/>and score margin <= 0.10?}
    ROUTE -- No --> FAST
    ROUTE -- Yes --> DEEP
    FAST --> DRAFT[Draft from retrieved passages]
    DEEP --> DRAFT
    DRAFT --> GEN[Local Ollama generation<br/>or extractive fallback]
    GEN --> VERIFY[Check source pairs, body length,<br/>and groundedness]
    VERIFY --> PASS{Checks pass?}
    PASS -- Yes --> ANSWER[VERIFIED memorandum<br/>with Sources footer]
    PASS -- No --> RETRY{Retry available?}
    RETRY -- Yes --> DRAFT
    RETRY -- No --> NO
```

### Retrieval

The server stores indexed case records and page chunks in `data/chroma_db/collections.json`. Despite the directory and some internal labels, this implementation does **not** connect to a ChromaDB service.

Chunks contain up to 200 words with a 25-word overlap. Case ranking combines a project-defined legal-concept/hash vector with BM25 scoring (55%/45%); passage ranking combines the same vector approach with BM25 (52%/48%). These are in-process heuristics, not calls to a BGE embedding model. Chunks below the 0.40 relevance floor are not passed to generation. FAST uses up to four passing chunks from the leading case. DEEP THINKING evaluates up to three qualifying cases separately, with up to two chunks per case. AUTO selects DEEP THINKING when the second case also meets the 0.40 floor and its score is within 0.10 of the leading case; otherwise it selects FAST.

The optional reranking control adds a phrase-match score boost in code; it does not load a cross-encoder model.

### Generation and verification

When Ollama is available, Clerk uses its configured local model (default: `qwen2.5:7b-instruct`) to draft and check answers. If generation is unavailable, the server falls back to extractive text. If the Ollama groundedness check is unavailable or returns unusable output, a deterministic token-overlap check is used instead.

The output gates are:

1. **Citation match:** a `Sources:` footer is required, and every listed `Case_Name, Page X` pair must match a retrieved chunk.
2. **Body length:** the answer body must contain at least 15 words.
3. **Groundedness:** Ollama is asked to judge whether factual assertions are supported by the retrieved excerpts. The fallback compares tokens in each substantive sentence with tokens in the excerpts; it passes only if at least one sentence is supported and none are flagged unsupported.

Clerk retries a failed draft once when its time budget allows. FAST returns the no-answer text if the final draft still fails. DEEP THINKING returns only case sections that passed their checks; if no section passes, it returns the no-answer text. The citation check verifies that a page reference exists in retrieved text, not that the text or legal authority is authentic or current. The LLM judge and token-overlap fallback can both miss errors.

## Evaluation

These are manual smoke checks, not a benchmark:

| Check | Method | Result |
| --- | --- | --- |
| Type-check | `npm run lint` | Passed |
| Production build | `npm run build` | Passed; Vite warns that `vite.config.ts` uses `__dirname` with the native config loader, and that the main JavaScript chunk is over 500 kB (701.33 kB in this build) |
| App startup | `GET /` and `GET /api/status` against the running server | HTTP 200; status reported 5 cases, 14 chunks, and Ollama/model available |
| Supported query | FAST API query: “What is the rule under Section 74 when actual loss is difficult to prove?” | `VERIFIED`, 2 matched source pairs, no retry; 133,330 ms |
| Out-of-corpus query | Asked for the boiling point of water on Mars and an unrelated stock price | `INSUFFICIENT`; exact no-answer text; 4 ms |

These observations cover one supported and one unsupported query only. They do not establish an accuracy rate or legal correctness; the repository does not include a labeled evaluation benchmark.

## Corpus

The default dossier contains five sample records defined in `src/server/seedCorpus.ts`:

- `ONGC_vs_Saw_Pipes_2003`
- `Kailash_Nath_Associates_2015`
- `Fateh_Chand_vs_Balkishan_Das_1963`
- `Delaware_Veil_Piercing_Precedents`
- `NY_CPLR_214a_Medical_Malpractice`

These are text records embedded in the project, not a live or independently validated law database. Users can add their own PDFs through the app.

## Tech stack

| Layer | Implementation |
| --- | --- |
| Frontend | React, TypeScript, Vite |
| PDF text extraction | PDF.js in the browser |
| API/server | Express and TypeScript, run with `tsx` |
| Retrieval | In-process legal-concept/hash vectorizer and BM25 |
| Persistence | Local JSON file at `data/chroma_db/collections.json` |
| Generation and groundedness | Optional local Ollama model; default `qwen2.5:7b-instruct` |

## Known limitations

- The bundled corpus is small and consists of embedded sample text. Results are limited to indexed material.
- PDF.js extracts embedded text; there is no OCR pipeline for image-only/scanned pages.
- Retrieval and fallback groundedness are heuristics. The verifier is not an independent legal review or a formal quality benchmark.
- Latency depends on the local model and hardware. The single supported-query smoke check above took about 133 seconds. Default generation and verifier timeouts are each 120 seconds; retries or multi-case mode can take longer.
- The server listens on `0.0.0.0:3000` and has no authentication. Extracted document text is persisted as plain JSON in `data/chroma_db/collections.json`, which is tracked by Git. Do not expose the server to untrusted networks or commit confidential case material.
- The page loads fonts from Google Fonts, so the app is not fully offline.
- The Vite production build completes with a native config-loader compatibility warning for `__dirname` and a main JavaScript chunk-size warning.

## Running locally

### Requirements

- Node.js `^20.19.0` or `>=22.12.0`
- npm
- Ollama is optional; it enables local model generation and groundedness checks

### Install and start

From the repository root:

```sh
npm ci --legacy-peer-deps
npm run dev
```

The install flag is needed because the lockfile uses `esbuild` 0.25 while Vite 8 declares an optional peer range of `^0.27.0 || ^0.28.0`; plain `npm ci` fails peer resolution. The locked dependency set passes the build check below.

Open [http://localhost:3000](http://localhost:3000). A sample dossier is available from the sidebar; PDFs can also be uploaded there.

To enable the default local model, install [Ollama](https://ollama.com/), start its service if it is not already running, and pull the model:

```sh
ollama serve
ollama pull qwen2.5:7b-instruct
```

The server reads optional settings from `.env`:

| Variable | Default | Description |
| --- | --- | --- |
| `OLLAMA_BASE_URL` | `http://127.0.0.1:11434` | Ollama server URL |
| `OLLAMA_MODEL` | `qwen2.5:7b-instruct` | Model used for generation and verification |
| `OLLAMA_SUMMARY_TIMEOUT_SECONDS` | `60` | Case-summary timeout |
| `OLLAMA_QUERY_TIMEOUT_SECONDS` | `120` | Query-generation timeout |
| `OLLAMA_VERIFIER_TIMEOUT_SECONDS` | `120` | Groundedness-check timeout |

Without Ollama, the app still starts and uses its deterministic fallbacks, but verification is weaker.

### Other commands

```sh
npm run lint   # Type-check the project
npm run build  # Build the frontend
npm start      # Start the app server
```

For production serving through Express, run `npm run build`, set `NODE_ENV=production`, then run `npm start`.

## Project structure

```text
server.ts                         Express API and Vite/production server
src/App.tsx                       Main React application
src/components/                   Dossier, citation inspector, memorandum UI
src/server/ragEngine.ts           Retrieval, generation, verification, persistence
src/server/seedCorpus.ts          Bundled sample records and initial history
src/utils/pdfParser.ts            Browser PDF text extraction
data/chroma_db/collections.json   Persisted local index
```
