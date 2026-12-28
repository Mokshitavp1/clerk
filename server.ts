import 'dotenv/config';
import express from 'express';
import fs from 'fs';
import path from 'path';
import { createServer as createViteServer } from 'vite';
import { ClerkRAGEngine, clerkRagEngine, checkOllamaHealth, PYTHON_SIDECAR_URL } from './src/server/ragEngine.ts';
import { INITIAL_QUERY_HISTORY } from './src/server/seedCorpus.ts';
import { LegalDocumentInput, RetrievalMode } from './src/types/clerk.ts';

const DEFAULT_WORKSPACE_ID = 'sample-dossier';
const DATA_DIR = path.resolve(process.cwd(), 'data', 'index');
const WORKSPACE_MANIFEST = path.join(DATA_DIR, 'workspaces.json');
interface WorkspaceRecord {
  id: string;
  name: string;
  created_at: string;
}

const workspaceEngines = new Map<string, ClerkRAGEngine>([
  [DEFAULT_WORKSPACE_ID, clerkRagEngine],
]);

function readWorkspaces(): WorkspaceRecord[] {
  if (!fs.existsSync(WORKSPACE_MANIFEST)) return [];
  const records = JSON.parse(fs.readFileSync(WORKSPACE_MANIFEST, 'utf-8')) as WorkspaceRecord[];
  if (!Array.isArray(records)) throw new Error('Workspace registry is invalid.');
  return records;
}

function writeWorkspaces(workspaces: WorkspaceRecord[]): void {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(WORKSPACE_MANIFEST, JSON.stringify(workspaces, null, 2), 'utf-8');
}

function getWorkspaceEngine(workspaceId: unknown): ClerkRAGEngine {
  const id = String(workspaceId || DEFAULT_WORKSPACE_ID);
  if (id === DEFAULT_WORKSPACE_ID) return clerkRagEngine;
  if (!/^[a-z0-9][a-z0-9_-]{0,48}$/.test(id) || !readWorkspaces().some((item) => item.id === id)) {
    throw new Error('Unknown matter workspace.');
  }
  let engine = workspaceEngines.get(id);
  if (!engine) {
    engine = new ClerkRAGEngine({
      storePath: path.join(DATA_DIR, 'workspaces', `${id}.json`),
      seedDefault: false,
    });
    workspaceEngines.set(id, engine);
  }
  return engine;
}

async function startServer() {
  const app = express();
  const PORT = 3000;

  app.use(express.json({ limit: '50mb' }));

  app.get('/api/workspaces', (_req, res) => {
    try {
      res.json({
        workspaces: [
          { id: DEFAULT_WORKSPACE_ID, name: 'Sample Dossier' },
          ...readWorkspaces(),
        ],
      });
    } catch (error) {
      res.status(500).json({
        error: error instanceof Error ? error.message : 'Failed to load matter workspaces',
      });
    }
  });

  app.post('/api/workspaces', (req, res) => {
    try {
      const name = String(req.body?.name || '').trim();
      if (!name || name.length > 60) {
        res.status(400).json({ error: 'Matter name must contain 1 to 60 characters.' });
        return;
      }
      const workspaces = readWorkspaces();
      const baseId = name
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '')
        .slice(0, 40) || 'matter';
      let id = baseId;
      let suffix = 2;
      while (id === DEFAULT_WORKSPACE_ID || workspaces.some((item) => item.id === id)) {
        id = `${baseId}-${suffix++}`;
      }
      const workspace = { id, name, created_at: new Date().toISOString() };
      writeWorkspaces([...workspaces, workspace]);
      getWorkspaceEngine(id);
      res.status(201).json({ workspace });
    } catch (error) {
      res.status(500).json({
        error: error instanceof Error ? error.message : 'Failed to create matter workspace',
      });
    }
  });

  // GET /api/status — Returns local index status, Ollama health, dossier cases, and seed history
  app.get('/api/status', async (_req, res) => {
    try {
      const engine = getWorkspaceEngine(_req.query.workspace);
      const status = engine.getStatus();
      const ollama = await checkOllamaHealth();
      let docling = false;
      try {
        const sidecarResponse = await fetch(`${PYTHON_SIDECAR_URL}/health`, {
          signal: AbortSignal.timeout(2500),
        });
        docling = sidecarResponse.ok;
      } catch {
        docling = false;
      }
      res.json({
        ...status,
        ollama,
        docling,
        initial_history:
          _req.query.workspace === DEFAULT_WORKSPACE_ID || !_req.query.workspace
            ? INITIAL_QUERY_HISTORY
            : [],
      });
    } catch (error) {
      res.status(500).json({
        error: error instanceof Error ? error.message : 'Failed to load index status',
      });
    }
  });

  // GET /api/ollama/health — Live health check for local Ollama daemon
  app.get('/api/ollama/health', async (_req, res) => {
    try {
      const ollama = await checkOllamaHealth();
      res.json(ollama);
    } catch (error) {
      res.status(500).json({
        error: error instanceof Error ? error.message : 'Failed to check Ollama health',
      });
    }
  });

  app.get('/api/sidecar/health', async (_req, res) => {
    try {
      const response = await fetch(`${PYTHON_SIDECAR_URL}/health`, {
        signal: AbortSignal.timeout(2500),
      });
      if (!response.ok) {
        res.json({ connected: false });
        return;
      }
      const health = await response.json();
      res.json({ connected: true, ...health });
    } catch {
      res.json({ connected: false });
    }
  });

  // GET /api/cases/:caseName/chunks — Returns all 1-indexed page chunks for Visual Citation Inspector
  app.get('/api/cases/:caseName/chunks', (req, res) => {
    try {
      const engine = getWorkspaceEngine(req.query.workspace);
      const chunks = engine.getCaseChunks(req.params.caseName);
      res.json({ case_name: req.params.caseName, chunks });
    } catch (error) {
      res.status(500).json({
        error: error instanceof Error ? error.message : 'Failed to load case chunks',
      });
    }
  });

  // POST /api/parse-pdf — Optional local Docling OCR fallback for scanned PDFs
  app.post(
    '/api/parse-pdf',
    express.raw({ type: 'application/pdf', limit: '50mb' }),
    async (req, res) => {
      const sidecarUrl = (process.env.PYTHON_SIDECAR_URL || 'http://127.0.0.1:8001').replace(
        /\/$/,
        ''
      );
      const fileName = String(req.headers['x-file-name'] || 'document.pdf');
      const pdfBuffer = req.body as Buffer;

      if (!Buffer.isBuffer(pdfBuffer) || pdfBuffer.length === 0) {
        res.status(400).json({ error: 'Empty PDF payload.' });
        return;
      }

      try {
        const form = new FormData();
        form.append('file', new Blob([new Uint8Array(pdfBuffer)], { type: 'application/pdf' }), fileName);

        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 120_000);
        const sidecarRes = await fetch(`${sidecarUrl}/parse-pdf`, {
          method: 'POST',
          body: form,
          signal: controller.signal,
        });
        clearTimeout(timer);

        const payload = await sidecarRes.json().catch(() => ({}));
        if (!sidecarRes.ok) {
          res.status(sidecarRes.status).json({
            error: payload?.detail || `Docling sidecar returned HTTP ${sidecarRes.status}`,
          });
          return;
        }
        res.json(payload);
      } catch (error) {
        res.status(503).json({
          error: `Local Docling OCR sidecar unavailable at ${sidecarUrl}. Start python_sidecar/sidecar.py to parse scanned PDFs.`,
          detail: error instanceof Error ? error.message : String(error),
        });
      }
    }
  );

  // POST /api/ingest — Indexes or atomically replaces legal PDFs in the local case index
  app.post('/api/ingest', async (req, res) => {
    try {
      const documents = (req.body?.documents || []) as LegalDocumentInput[];
      if (!Array.isArray(documents) || documents.length === 0) {
        res.status(400).json({ error: 'No valid documents provided for indexing.' });
        return;
      }
      if (String(req.body?.workspace_id || DEFAULT_WORKSPACE_ID) === DEFAULT_WORKSPACE_ID) {
        res.status(400).json({ error: 'Create or select a matter workspace before indexing client documents.' });
        return;
      }
      const engine = getWorkspaceEngine(req.body?.workspace_id);
      const result = await engine.ingestDocuments(documents);
      const status = engine.getStatus();
      res.json({
        ...result,
        cases: status.cases,
      });
    } catch (error) {
      res.status(500).json({
        error: error instanceof Error ? error.message : 'Failed to index uploaded documents',
      });
    }
  });

  // DELETE /api/cases/:caseName — Removes a case from the local index
  app.delete('/api/cases/:caseName', (req, res) => {
    try {
      const engine = getWorkspaceEngine(req.query.workspace);
      const status = engine.deleteCase(req.params.caseName);
      res.json(status);
    } catch (error) {
      res.status(500).json({
        error: error instanceof Error ? error.message : 'Failed to remove case',
      });
    }
  });

  // POST /api/cases/clear — Clears all indexed cases
  app.post('/api/cases/clear', (req, res) => {
    try {
      const engine = getWorkspaceEngine(req.body?.workspace_id);
      const status = engine.clearAllCases();
      res.json(status);
    } catch (error) {
      res.status(500).json({
        error: error instanceof Error ? error.message : 'Failed to clear cases',
      });
    }
  });

  // POST /api/cases/restore — Restores default landmark legal dossier
  app.post('/api/cases/restore', async (req, res) => {
    try {
      if (String(req.body?.workspace_id || DEFAULT_WORKSPACE_ID) !== DEFAULT_WORKSPACE_ID) {
        res.status(400).json({ error: 'The sample dossier can only be restored in its own workspace.' });
        return;
      }
      const engine = getWorkspaceEngine(req.body?.workspace_id);
      const status = await engine.restoreDefaultDossier();
      res.json(status);
    } catch (error) {
      res.status(500).json({
        error: error instanceof Error ? error.message : 'Failed to restore landmark dossier',
      });
    }
  });

  // The legacy endpoint remains available for clients using the old route.
  const setPhraseMatchBoost = (req: express.Request, res: express.Response) => {
    try {
      const enabled = Boolean(req.body?.enabled);
      const engine = getWorkspaceEngine(req.body?.workspace_id);
      const status = engine.setPhraseMatchBoost(enabled);
      res.json(status);
    } catch (error) {
      res.status(500).json({
        error: error instanceof Error ? error.message : 'Failed to toggle phrase-match boost',
      });
    }
  };
  app.post('/api/phrase-boost', setPhraseMatchBoost);
  app.post('/api/reranker', setPhraseMatchBoost);

  // POST /api/query — Executes 2-stage hybrid retrieval, relevance filtering, and 3-layer verification
  app.post('/api/query', async (req, res) => {
    try {
      const query = String(req.body?.query || '').trim();
      const mode = (req.body?.mode || 'FAST') as RetrievalMode;
      const forceFast = Boolean(req.body?.forceFast);
      const extractiveOnly = Boolean(req.body?.extractiveOnly);

      if (!query) {
        res.status(400).json({ error: 'Please enter a legal question or fact pattern.' });
        return;
      }

      const engine = getWorkspaceEngine(req.body?.workspace_id);
      const result = await engine.executeQuery({ query, mode, forceFast, extractiveOnly });
      res.json(result);
    } catch (error) {
      res.status(500).json({
        error: error instanceof Error ? error.message : 'Failed to execute legal query',
      });
    }
  });

  app.post('/api/query/stream', async (req, res) => {
    try {
      const query = String(req.body?.query || '').trim();
      if (!query) {
        res.status(400).json({ error: 'Please enter a legal question or fact pattern.' });
        return;
      }
      const engine = getWorkspaceEngine(req.body?.workspace_id);
      res.status(200);
      res.set({
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      res.flushHeaders();
      const send = (event: string, data: unknown) => {
        res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      };
      const result = await engine.executeQuery({
        query,
        mode: (req.body?.mode || 'FAST') as RetrievalMode,
        forceFast: Boolean(req.body?.forceFast),
        extractiveOnly: Boolean(req.body?.extractiveOnly),
        onProgress: (step) => send('progress', { step }),
        onToken: (token) => send('token', { token }),
      });
      send('result', result);
      res.end();
    } catch (error) {
      if (!res.headersSent) {
        res.status(500).json({
          error: error instanceof Error ? error.message : 'Failed to execute legal query',
        });
        return;
      }
      res.write(
        `event: error\ndata: ${JSON.stringify({
          error: error instanceof Error ? error.message : 'Failed to execute legal query',
        })}\n\n`
      );
      res.end();
    }
  });

  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, '127.0.0.1', () => {
    console.log(`Clerk Legal Retrieval Assistant server listening on http://localhost:${PORT}`);
  });
}

startServer();
