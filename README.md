# Clerk

**Clerk is a local-first legal research assistant for a curated case corpus. It drafts a cited memorandum only when retrieval and verification checks pass; otherwise it returns “No verified answer could be found.”**

It is for lawyers and legal researchers working with a defined set of documents. Clerk is a research aid, not legal advice, and its checks do not establish that a legal conclusion is correct.

![Clerk showing a verified Section 74 answer with case-and-page sources](public/clerk-demo.png)

## The core idea

A plausible answer is not enough for legal research. Clerk's default behavior is to refuse when it cannot retrieve sufficiently relevant material or when the answer fails its checks. A `VERIFIED` status means the configured checks passed against retrieved text; it is not a guarantee of legal accuracy, authenticity, or currency.

## How it works

```mermaid
flowchart TD
    PDF[PDF upload] --> PARSE[Browser PDF.js text extraction]
    PARSE --> CHUNK[Page-aware chunks<br/>200 words, 25-word overlap]
    CHUNK -->     STORE[(Matter-specific local JSON index)]

    Q[Question] --> NAMED{Named terms and<br/>query coverage match?}
    WS[Selected matter workspace] --> NAMED
    STORE --> NAMED
    NAMED -- No --> NO[INSUFFICIENT<br/>No verified answer]
    NAMED -- Yes --> CASES[Stage 1: rank cases<br/>concept/hash vector + BM25]
    CASES --> CASEFLOOR{Case score >= 0.40?}
    CASEFLOOR -- No --> NO
    CASEFLOOR -- Yes --> PASSAGES[Stage 2: rank page chunks]
    PASSAGES --> CHUNKFLOOR{Chunk score >= 0.40?}
    CHUNKFLOOR -- No --> NO
    CHUNKFLOOR -- Yes --> MODE{FAST, DEEP THINKING,<br/>or AUTO}
    MODE --> DRAFT[Draft from retrieved passages]
    DRAFT --> GEN[Ollama generation<br/>or extractive fallback]
    GEN --> VERIFY[Verify source pairs,<br/>minimum length, groundedness]
    VERIFY --> CHECKS{All checks pass?}
    CHECKS -- Yes --> ANSWER[VERIFIED memorandum<br/>with case/page sources]
    CHECKS -- No --> RETRY{Retry available?}
    RETRY -- Yes --> DRAFT
    RETRY -- No --> NO
```

### Retrieval

The Sample Dossier stores page-aware chunks and case records in the runtime-generated `data/index/collections.json`; named matters use separate files under `data/index/workspaces/`. Retrieval uses a project-defined legal-concept/hash vectorizer and BM25: case ranking weights them 55%/45%, and chunk ranking weights them 52%/48%. This is in-process scoring, not a call to a hosted embedding service.

Before generation, Clerk rejects unmatched capitalized names and requires at least 70% of meaningful query terms to overlap each candidate case. Case and chunk results also need to meet the 0.40 relevance floor. FAST selects up to four chunks from the leading case. DEEP THINKING considers up to three cases, with up to two chunks per case. AUTO selects DEEP THINKING when a second case meets the floor and scores within 0.10 of the leading case. The optional **Phrase Boost** control applies a small query-sensitive score adjustment, with a larger boost for a handful of exact phrase matches; it is not a separate reranking model.

### Matter workspaces and query progress

The **Sample Dossier** is a separate reference workspace. Create a named matter before uploading client documents; each matter has its own persisted index under `data/index/workspaces/`, and retrieval is limited to the selected matter. Query history is saved in browser `localStorage` under a workspace-specific key. Queries stream actual retrieval/grade/verification stage changes over SSE and forward model output tokens while generation is in progress; streamed text is explicitly marked unverified until final checks finish.

### Generation and verification

Clerk uses the local Python sidecar by default. It loads a GGUF model with `llama-cpp-python` (default: Qwen 2.5 1.5B Instruct) to draft responses; the model is downloaded from Hugging Face the first time it is needed. Ollama remains an optional alternative provider. If the selected provider is unavailable, Clerk uses an extractive fallback.

The verifier checks:

1. **Citation validity:** every `Case_Name, Page X` pair in the required `Sources:` footer must match a chunk retrieved for that answer.
2. **Minimum body length:** at least 15 words before the sources footer.
3. **Critical legal details:** numeric values, dates, and `§` references in the answer must occur in retrieved text. A matching claim cannot silently drop an explicit source negation.
4. **Groundedness:** when `CLERK_ENABLE_LLM_VERIFIER=1`, the selected LLM provider judges support against retrieved excerpts; otherwise a deterministic token-overlap check is used.

Clerk retries a failed draft once when its time budget allows. FAST returns the no-answer text when the final answer fails. DEEP THINKING returns only case sections that passed, and refuses if none pass. The citation check confirms that a page reference exists in the retrieved context; it does not verify the underlying source document or legal proposition.

## Evaluation

`npm run evaluate` sends questions through the running `/api/query` endpoint and checks expected statuses, cited authorities, claim-level answer assertions, and whether each asserted claim is present in the cited retrieved page. It also reports expected-source recall, retrieval Recall@3, unexpected citations, and median/p95 latency. Use `npm run evaluate -- --extractive` to run the same checks without generation; otherwise the configured generation path is evaluated. The report labels which mode ran instead of inferring it from Ollama health.

The current 23 questions and claim assertions are a small, hand-authored regression suite over the five-record sample dossier. They test consistency with this app's embedded corpus, not the truth or currency of the underlying law; the corpus and expected assertions have not been independently reviewed. They are a useful engineering gate, not a legal benchmark or substitute for legal review. A previous extractive-fallback run reported 10/10 supported source checks, 10/10 out-of-scope refusals, and 3/3 tricky checks. A separate live-model query check is reported below:

| Check | Method | Result |
| --- | --- | --- |
| 10 corpus-supported questions | Require `VERIFIED` and the expected case name(s) in citations | 10/10 passed |
| 10 out-of-scope questions | Require the exact `INSUFFICIENT` fallback and no citations | 10/10 refused |
| 3 tricky checks | Compare ONGC and Kailash sources; ask for absent Maula Bux; mix Indian Section 74 with New York malpractice law | 3/3 expected outcomes |
| Fallback latency | Supported queries in that run, n=10 | 6 ms median; excludes model generation |
| Ollama-backed latency | One supported-query check with the configured model, n=1 | 108,149 ms; the expected case source matched, but this is not a percentile |

The historical checks above predate the claim-level assertions and remain smoke-test results, not an independently labeled legal benchmark. The fallback and live-model timings are not comparable.

Development checks:

| Check | Command | Result |
| --- | --- | --- |
| TypeScript check | `npm run lint` | Passed |
| Production build | `npm run build` | Passed; Vite reports a `__dirname` config-loader compatibility warning and a main-chunk size warning |

## Corpus

The default dossier contains five embedded text records from `src/server/seedCorpus.ts`:

- `ONGC_vs_Saw_Pipes_2003`
- `Kailash_Nath_Associates_2015`
- `Fateh_Chand_vs_Balkishan_Das_1963`
- `Delaware_Veil_Piercing_Precedents`
- `NY_CPLR_214a_Medical_Malpractice`

The corpus mixes Indian Section 74 materials with Delaware corporate-law and New York medical-malpractice materials. The latter are retained as additional sample domains for testing retrieval boundaries; this is not a comprehensive or independently validated legal database. Upload client PDFs only after creating or selecting a matter workspace.

## Tech stack

| Layer | Implementation |
| --- | --- |
| Frontend | React, TypeScript, Vite |
| PDF text extraction | PDF.js in the browser |
| API/server | Express and TypeScript via `tsx` |
| Retrieval | In-process legal-concept/hash vectorizer and BM25 |
| Persistence | Local JSON indexes per matter under `data/index/workspaces/`; browser-local query history |
| Generation and groundedness | Local Python GGUF model by default, optional Ollama provider, and extractive/token-overlap fallbacks |
| Fonts | Locally served Inter, Source Serif 4, and IBM Plex Mono assets |

## Known limitations

- The bundled corpus is small and consists of embedded sample text. Results are limited to the currently indexed documents.
- PDF.js extracts embedded text; scanned or image-only PDFs use the optional local Docling sidecar. The index stores extracted text, not original PDF binaries, so the citation inspector previews page chunks rather than rendering the original PDF.
- Retrieval and fallback groundedness are heuristics. Neither the verifier nor the smoke suite is a substitute for legal review.
- Latency depends on the configured model and hardware. One Ollama-backed query took about 133 seconds; the current evaluation run used the faster extractive fallback.
- The server binds to `127.0.0.1:3000` and has no authentication. Matter isolation prevents accidental cross-matter retrieval, but is not an access-control boundary between operating-system users. The local index is plain JSON. The Python sidecar and Ollama default to loopback; if either URL is pointed elsewhere, query context and document text will reach that configured endpoint.
- Local font assets remove the app's runtime external font request, but installing dependencies or downloading a model may require network access.

## Running locally

### Requirements

- Node.js `^20.19.0` or `>=22.12.0`
- npm
- Python 3.13 for the local Python LLM sidecar
- Ollama is optional; the Python sidecar is the default LLM provider

### Install and start

Use two PowerShell terminals from the repository root. In the first, install and start the local Python sidecar:

```powershell
py -3.13 -m venv python_sidecar\.venv
python_sidecar\.venv\Scripts\python.exe -m pip install -r python_sidecar\requirements.txt --extra-index-url https://abetlen.github.io/llama-cpp-python/whl/cpu
python_sidecar\.venv\Scripts\python.exe -m uvicorn python_sidecar.sidecar:app --host 127.0.0.1 --port 8001
```

In the second terminal, copy `.env.example` to `.env` once, then install and start Clerk:

```powershell
if (-not (Test-Path .env)) { Copy-Item .env.example .env }
npm ci --legacy-peer-deps
npm run dev
```

The legacy peer-dependency flag is needed with the checked-in lockfile. Open [http://localhost:3000](http://localhost:3000). The default dossier is seeded on first start; PDFs can be uploaded from the sidebar. The Python sidecar downloads its default GGUF model on the first query. No Ollama installation is needed.

To use Ollama instead, set `LLM_PROVIDER="ollama"` in `.env`, then install Ollama and pull the configured model:

```powershell
ollama pull qwen2.5:7b-instruct
```

Keep Ollama running in its own terminal with `ollama serve` if its desktop service is not already running.

Optional environment settings can be placed in `.env`:

| Variable | Default | Description |
| --- | --- | --- |
| `LLM_PROVIDER` | `python` | `python` uses only the Python sidecar; `auto` tries Python then Ollama |
| `PYTHON_SIDECAR_URL` | `http://127.0.0.1:8001` | Local Python sidecar URL |
| `OLLAMA_BASE_URL` | `http://127.0.0.1:11434` | Ollama server URL |
| `OLLAMA_MODEL` | `qwen2.5:7b-instruct` | Model used when `LLM_PROVIDER=ollama` |
| `OLLAMA_SUMMARY_TIMEOUT_SECONDS` | `60` | Case-summary timeout |
| `OLLAMA_QUERY_TIMEOUT_SECONDS` | `120` | Query-generation timeout |
| `OLLAMA_VERIFIER_TIMEOUT_SECONDS` | `120` | Groundedness-check timeout |

To run the evaluation, keep the app running and execute this in a second terminal:

```sh
npm run evaluate
```

Useful development commands:

```sh
npm run lint   # Type-check the project
npm run build  # Build the frontend
npm start      # Start the server
```

For production serving through Express, run `npm run build`, set `NODE_ENV=production`, then run `npm start`.

## Build notes

The Sample Dossier index is generated at `data/index/collections.json`; matter indexes and the workspace registry are generated under `data/index/workspaces/` and `data/index/workspaces.json`. These runtime files are ignored by Git; the bundled seed records remain in source. If the Sample Dossier path does not exist, startup imports a legacy `data/chroma_db/collections.json` store and converts its old field names. Font files and their licenses are included under `public/fonts/`.

## Roadmap

1. Reduce local-model query latency; the current evidence is one 133-second model-backed query.
2. Build a larger, independently reviewed, claim-level evaluation set.
3. Preserve source PDFs for original-page rendering in the citation inspector.
4. Expand the corpus with traceable source documents and explicit jurisdiction boundaries.

## Acknowledgements

Built by [Mokshita V P](https://github.com/Mokshitavp1), with GitHub Copilot as a coding assistant.
