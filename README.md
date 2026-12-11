# Clerk — Legal Retrieval Assistant

Clerk is a local legal research workspace for indexing case documents, retrieving relevant passages, and drafting citation-grounded legal memoranda. It supports PDF uploads, FAST and DEEP THINKING retrieval modes, citation inspection, and a sample landmark-case dossier.

## Requirements

- [Bun](https://bun.sh/) (or Node.js with npm)
- [Ollama](https://ollama.com/) for local model-assisted synthesis and verification (optional; the app can fall back to extractive synthesis)

## Run locally

1. Install dependencies with Bun:

   ```sh
   bun install
   ```

   Or use npm:

   ```sh
   npm install
   ```

2. (Optional) Start Ollama and download the default model:

   ```sh
   ollama serve
   ollama pull qwen2.5:7b-instruct
   ```

   If Ollama uses a different address or model, configure it with the environment variables below.

3. Start the app with the package manager you used:

   ```sh
   bun run dev
   ```

   Or, with npm:

   ```sh
   npm run dev
   ```

   Open [http://localhost:3000](http://localhost:3000). Upload PDFs from the dossier sidebar or load the sample cases to get started. The local index is persisted in `data/chroma_db/collections.json`.

## Configuration

The app reads optional settings from the environment (a `.env` file is supported):

| Variable | Default | Description |
| --- | --- | --- |
| `OLLAMA_BASE_URL` | `http://127.0.0.1:11434` | Ollama server URL |
| `OLLAMA_MODEL` | `qwen2.5:7b-instruct` | Model used for synthesis and verification |
| `OLLAMA_SUMMARY_TIMEOUT_SECONDS` | `60` | Summary generation timeout |
| `OLLAMA_QUERY_TIMEOUT_SECONDS` | `120` | Query generation timeout |
| `OLLAMA_VERIFIER_TIMEOUT_SECONDS` | `120` | Verification timeout |
| `CLERK_ENABLE_RERANK` | `0` | Set to `1` to enable reranking on startup |

## Other commands

```sh
bun run build    # Build the frontend
bun run preview  # Preview the Vite production build
bun run lint     # Type-check the project
```

The server listens on port `3000`. To serve the built frontend through the app server, build first and start with `NODE_ENV=production`.
