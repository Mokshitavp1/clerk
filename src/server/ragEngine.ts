import fs from 'fs';
import path from 'path';
import {
  AmbiguityAlert,
  CitedAuthority,
  LayerVerificationReport,
  LegalCaseRecord,
  LegalChunkRecord,
  LegalDocumentInput,
  OllamaHealthStatus,
  PerCaseIsolationResult,
  QueryExecutionResponse,
  RetrievalMode,
  ScoredCaseCandidate,
  ScoredChunkCandidate,
  VerificationStatus,
} from '../types/clerk.ts';
import { LANDMARK_LEGAL_DOCUMENTS } from './seedCorpus.ts';

// PRD Section 9 Contract Constants
export const TARGET_WORDS = 200;
export const OVERLAP_WORDS = 25;
export const AMBIGUITY_THRESHOLD = 0.1;
export const RELEVANCE_FLOOR = 0.4;
export const BODY_MIN_WORDS = 15;
export const FALLBACK_STRING =
  'No verified answer could be found in the uploaded documents for this question.';

// PRD Section 4.1 & 7.1 Local Ollama Configuration & Timeout Budgets
export const OLLAMA_BASE_URL = (process.env.OLLAMA_BASE_URL || 'http://127.0.0.1:11434').replace(
  /\/$/,
  ''
);
export const OLLAMA_MODEL = process.env.OLLAMA_MODEL || 'qwen2.5:7b-instruct';

export const OLLAMA_SUMMARY_TIMEOUT_MS =
  Number(process.env.OLLAMA_SUMMARY_TIMEOUT_SECONDS || 30) * 1000;
export const OLLAMA_QUERY_TIMEOUT_MS =
  Number(process.env.OLLAMA_QUERY_TIMEOUT_SECONDS || 40) * 1000;
export const OLLAMA_VERIFIER_TIMEOUT_MS =
  Number(process.env.OLLAMA_VERIFIER_TIMEOUT_SECONDS || 20) * 1000;
export const LLM_VERIFIER_ENABLED = process.env.CLERK_ENABLE_LLM_VERIFIER === '1';
export const LLM_PROVIDER = (process.env.LLM_PROVIDER || 'auto').toLowerCase(); // auto | python | ollama | extractive
export const PYTHON_SIDECAR_URL = (
  process.env.PYTHON_SIDECAR_URL || 'http://127.0.0.1:8001'
).replace(/\/$/, '');

// PRD Section 7.1 Retry & Total Budget Constants
export const OLLAMA_RETRY_QUERY_TIMEOUT_MS = 20 * 1000; // 20s bounded retry generation timeout
export const OLLAMA_RETRY_VERIFIER_TIMEOUT_MS = 15 * 1000; // 15s bounded retry verifier timeout
export const TOTAL_BUDGET_CAP_MS = 50 * 1000; // 50s total cap so queries stay under 1 minute

const DATA_DIR = path.resolve(process.cwd(), 'data', 'index');
const STORE_PATH = path.join(DATA_DIR, 'collections.json');
const LEGACY_STORE_PATH = path.resolve(process.cwd(), 'data', 'chroma_db', 'collections.json');

type StoredCaseRecord = LegalCaseRecord & {
  concept_vector?: number[];
  neural_embedding?: number[];
  embedding?: number[];
};

type StoredChunkRecord = LegalChunkRecord & {
  concept_vector?: number[];
  neural_embedding?: number[];
  embedding?: number[];
};

interface PersistedIndexStore {
  cases: StoredCaseRecord[];
  chunks: StoredChunkRecord[];
  phrase_match_boost_enabled: boolean;
}

interface PersistedStoreInput {
  cases?: StoredCaseRecord[];
  chunks?: StoredChunkRecord[];
  phrase_match_boost_enabled?: boolean;
  legal_cases?: StoredCaseRecord[];
  legal_chunks?: StoredChunkRecord[];
  reranker_enabled?: boolean;
}

function extractNumericAndStatutoryReferences(text: string): string[] {
  const numberWords =
    '(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand)';
  const references = new Set<string>();
  const patterns = [
    /§\s*[\w.-]+(?:\s*\([\w.-]+\))*/gi,
    /\b\d+(?:[.,]\d+)*(?:(?:\s*-\s*|\s+)(?:months?|years?|days?|weeks?|hours?|minutes?)|%|percent)\b|\b\d+(?:[.,]\d+)*\b(?![-\w])/gi,
    new RegExp(
      `\\b${numberWords}(?:(?:\\s+and\\s+|[-\\s]+)${numberWords})*\\s+(?:months?|years?|days?|weeks?|hours?|minutes?|percent)\\b`,
      'gi'
    ),
    /\b(?:January|February|March|April|May|June|July|August|September|October|November|December)\s+\d{1,2}(?:,\s*\d{4})?\b/gi,
    /\b\d{1,2}[/-]\d{1,2}[/-]\d{2,4}\b/g,
  ];
  for (const pattern of patterns) {
    for (const match of text.matchAll(pattern)) {
      references.add(match[0].replace(/\s+/g, ' ').trim().toLowerCase());
    }
  }
  return [...references];
}

const NEGATION_TERMS = new Set([
  'not', 'no', 'never', 'without', 'cannot', 'insufficient', 'insufficiency',
  'lack', 'lacks', 'lacking', 'neither', 'nor', 'unless',
]);

function hasNegationMismatch(bodyMarkdown: string, contextText: string): boolean {
  const contextSentences = contextText
    .split(/(?<=[.!?])\s+/)
    .map((sentence) => tokenize(sentence))
    .filter((tokens) => tokens.length > 0);
  const answerSentences = bodyMarkdown
    .split(/(?<=[.!?])\s+/)
    .map((sentence) => tokenize(sentence))
    .filter((tokens) => tokens.length > 0);

  return answerSentences.some((answerTokens) => {
    const answerNegations = answerTokens.filter((token) => NEGATION_TERMS.has(token));
    return contextSentences.some((sourceTokens) => {
      const overlap = answerTokens.filter((token) => sourceTokens.includes(token)).length;
      const sourceNegations = sourceTokens.filter((token) => NEGATION_TERMS.has(token));
      const sourceContentLength = sourceTokens.length - sourceNegations.length;
      const enoughOverlap =
        overlap >= 3 &&
        overlap / Math.max(1, sourceContentLength) >= 0.75 &&
        overlap / answerTokens.length >= 0.35;
      const answerIsNegated = answerNegations.length > 0;
      const sourceIsNegated = sourceNegations.length > 0;
      return enoughOverlap && answerIsNegated !== sourceIsNegated;
    });
  });
}

export function detectCriticalVerificationIssues(bodyMarkdown: string, contextText: string): string[] {
  const contextLower = contextText.toLowerCase();
  const unsupportedReferences = extractNumericAndStatutoryReferences(bodyMarkdown).filter((reference) => {
    let offset = contextLower.indexOf(reference);
    while (offset >= 0) {
      const before = contextLower[offset - 1];
      const after = contextLower[offset + reference.length];
      const embeddedBefore =
        Boolean(before && /[a-z0-9-]/.test(before)) ||
        (before === '.' && /\d/.test(contextLower[offset - 2] || ''));
      const embeddedAfter =
        Boolean(after && /[a-z0-9-]/.test(after)) ||
        (after === '.' && /\d/.test(contextLower[offset + reference.length + 1] || ''));
      if (!embeddedBefore && !embeddedAfter) {
        return false;
      }
      offset = contextLower.indexOf(reference, offset + 1);
    }
    return true;
  });
  return [
    ...unsupportedReferences.map((reference) => `Unsupported numeric/statutory reference: ${reference}`),
    ...(hasNegationMismatch(bodyMarkdown, contextText)
      ? ['A source-supported negation appears to be omitted from a matching answer claim.']
      : []),
  ];
}

/**
 * Checks local Ollama daemon health and model availability at http://127.0.0.1:11434/api/tags
 */
export async function checkOllamaHealth(): Promise<OllamaHealthStatus> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 2500);
  try {
    const res = await fetch(`${OLLAMA_BASE_URL}/api/tags`, {
      method: 'GET',
      signal: controller.signal,
    });
    clearTimeout(timeout);

    if (!res.ok) {
      return {
        connected: false,
        base_url: OLLAMA_BASE_URL,
        target_model: OLLAMA_MODEL,
        model_available: false,
        installed_models: [],
        guidance: `Ollama responded with HTTP ${res.status}. Run 'ollama serve' and 'ollama pull ${OLLAMA_MODEL}'.`,
      };
    }

    const data = (await res.json()) as { models?: Array<{ name: string }> };
    const installed = (data.models || []).map((m) => m.name);
    const modelAvailable = installed.some((name) => {
      if (name === OLLAMA_MODEL) return true;
      // Match implicit ':latest' tag only when target model omits an explicit tag
      if (!OLLAMA_MODEL.includes(':') && name === `${OLLAMA_MODEL}:latest`) return true;
      return false;
    });

    return {
      connected: true,
      base_url: OLLAMA_BASE_URL,
      target_model: OLLAMA_MODEL,
      model_available: modelAvailable,
      installed_models: installed,
      guidance: modelAvailable
        ? undefined
        : `Ollama is running, but '${OLLAMA_MODEL}' is not pulled yet. Run: ollama pull ${OLLAMA_MODEL}`,
    };
  } catch {
    clearTimeout(timeout);
    return {
      connected: false,
      base_url: OLLAMA_BASE_URL,
      target_model: OLLAMA_MODEL,
      model_available: false,
      installed_models: [],
      guidance: `Local Ollama server not detected at ${OLLAMA_BASE_URL}. Start it with 'ollama serve' and pull the model with 'ollama pull ${OLLAMA_MODEL}'. Using deterministic extractive legal synthesis while offline.`,
    };
  }
}

/**
 * Calls the local Python sidecar /generate endpoint (llama-cpp-python) with strict timeout.
 */
async function callPythonSidecarGenerate(params: {
  prompt: string;
  system?: string;
  timeoutMs: number;
  jsonFormat?: boolean;
  onToken?: (token: string) => void;
}): Promise<string | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), params.timeoutMs);

  try {
    const res = await fetch(`${PYTHON_SIDECAR_URL}/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        prompt: params.prompt,
        system: params.system,
        max_tokens: 260,
        temperature: 0.1,
        json_format: Boolean(params.jsonFormat),
        stream: Boolean(params.onToken),
      }),
      signal: controller.signal,
    });

    if (!res.ok) return null;

    if (params.onToken && res.body) {
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let pending = '';
      let output = '';
      while (true) {
        const { done, value } = await reader.read();
        pending += decoder.decode(value, { stream: !done });
        const lines = pending.split('\n');
        pending = lines.pop() || '';
        for (const line of lines) {
          if (!line.trim()) continue;
          const event = JSON.parse(line) as { response?: string; error?: string };
          if (event.error) throw new Error(event.error);
          if (event.response) {
            output += event.response;
            params.onToken(event.response);
          }
        }
        if (done) break;
      }
      if (pending.trim()) {
        const event = JSON.parse(pending) as { response?: string; error?: string };
        if (event.error) throw new Error(event.error);
        if (event.response) {
          output += event.response;
          params.onToken(event.response);
        }
      }
      return output.trim() || null;
    }

    const data = (await res.json()) as { response?: string };
    return data.response ? data.response.trim() : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Unified local LLM caller: prefers Python sidecar (llama-cpp-python) or Ollama based on LLM_PROVIDER.
 */
async function callLocalLLMGenerate(params: {
  prompt: string;
  system?: string;
  timeoutMs: number;
  jsonFormat?: boolean;
  onToken?: (token: string) => void;
}): Promise<string | null> {
  if (LLM_PROVIDER === 'extractive') return null;
  if (LLM_PROVIDER === 'python') {
    return callPythonSidecarGenerate(params);
  }
  if (LLM_PROVIDER === 'ollama') {
    return callLocalOllamaGenerate(params);
  }

  // 'auto': try Python sidecar first (so Ollama can be uninstalled), then Ollama
  const sidecarResult = await callPythonSidecarGenerate(params);
  if (sidecarResult) return sidecarResult;
  return callLocalOllamaGenerate(params);
}

/**
 * Calls the local Ollama /api/generate endpoint with strict AbortController timeout.
 */
async function callLocalOllamaGenerate(params: {
  prompt: string;
  system?: string;
  timeoutMs: number;
  jsonFormat?: boolean;
  onToken?: (token: string) => void;
}): Promise<string | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), params.timeoutMs);

  try {
    const bodyPayload: Record<string, unknown> = {
      model: OLLAMA_MODEL,
      prompt: params.prompt,
      stream: Boolean(params.onToken),
      keep_alive: '2m',
      options: {
        temperature: 0.1,
        num_predict: 260,
        num_ctx: 2048,
      },
    };

    if (params.system) {
      bodyPayload.system = params.system;
    }
    if (params.jsonFormat) {
      bodyPayload.format = 'json';
    }

    const res = await fetch(`${OLLAMA_BASE_URL}/api/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(bodyPayload),
      signal: controller.signal,
    });

    if (!res.ok) return null;

    if (!params.onToken || !res.body) {
      const data = (await res.json()) as { response?: string };
      return data.response ? data.response.trim() : null;
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let pending = '';
    let output = '';
    while (true) {
      const { done, value } = await reader.read();
      pending += decoder.decode(value, { stream: !done });
      const lines = pending.split('\n');
      pending = lines.pop() || '';
      for (const line of lines) {
        if (!line.trim()) continue;
        const event = JSON.parse(line) as { response?: string; done?: boolean };
        if (event.response) {
          output += event.response;
          params.onToken(event.response);
        }
      }
      if (done) break;
    }
    return output.trim() || null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// FR-1.3: Sanitize case name from file basename
export function sanitizeCaseName(fileName: string): string {
  const base = path.basename(fileName, path.extname(fileName));
  return (
    base
      .replace(/[^a-zA-Z0-9_-]/g, '_')
      .replace(/_+/g, '_')
      .replace(/^_|_$/g, '') || 'Untitled_Case'
  );
}

// FR-1.2: Clause/paragraph-aware sliding window chunker (target_words = 200, overlap_words = 25) preserving 1-indexed page numbers
export function chunkDocumentPages(
  caseName: string,
  pages: Array<{ page_number: number; text: string }>
): LegalChunkRecord[] {
  const chunks: LegalChunkRecord[] = [];
  const stride = TARGET_WORDS - OVERLAP_WORDS; // 175 words

  for (const page of pages) {
    const pageNum = Math.max(1, Math.floor(page.page_number));
    const paragraphs = page.text
      .split(/\n{2,}|(?=\n(?:Section|Article|Clause|Rule|HEADNOTE|HOLDING|\d+\.)\s)/i)
      .map((p) => p.replace(/\s+/g, ' ').trim())
      .filter(Boolean);

    if (paragraphs.length === 0) continue;

    let chunkIdx = 0;
    let bufferWords: string[] = [];

    const flushBuffer = () => {
      if (bufferWords.length === 0) return;
      chunks.push({
        chunk_id: `${caseName}_p${pageNum}_c${chunkIdx}`,
        case_name: caseName,
        page_number: pageNum,
        chunk_index: chunkIdx,
        text: bufferWords.join(' '),
        word_count: bufferWords.length,
      });
      chunkIdx++;
    };

    for (const para of paragraphs) {
      const paraWords = para.split(' ').filter(Boolean);
      if (paraWords.length === 0) continue;

      if (bufferWords.length > 0 && bufferWords.length + paraWords.length > TARGET_WORDS) {
        flushBuffer();
        bufferWords = bufferWords.slice(-OVERLAP_WORDS);
      }

      if (paraWords.length <= TARGET_WORDS) {
        if (bufferWords.length + paraWords.length <= TARGET_WORDS) {
          bufferWords.push(...paraWords);
          continue;
        }
      }

      // Single paragraph exceeds TARGET_WORDS: combine with overlap and slide
      const combined = [...bufferWords, ...paraWords];
      bufferWords = [];
      for (let start = 0; start < combined.length; start += stride) {
        const slice = combined.slice(start, start + TARGET_WORDS);
        if (slice.length === 0) break;
        chunks.push({
          chunk_id: `${caseName}_p${pageNum}_c${chunkIdx}`,
          case_name: caseName,
          page_number: pageNum,
          chunk_index: chunkIdx,
          text: slice.join(' '),
          word_count: slice.length,
        });
        chunkIdx++;
        if (start + TARGET_WORDS >= combined.length) break;
      }
    }

    flushBuffer();
  }

  return chunks;
}

// Local Dense Semantic Vectorizer
const LEGAL_CONCEPT_DIMENSIONS: string[][] = [
  ['section', '74', '73', 'contract', 'act', '1872', 'indian'],
  ['liquidated', 'damages', 'penalty', 'stipulated', 'sum', 'forfeiture', 'earnest', 'money'],
  ['genuine', 'pre-estimate', 'preestimate', 'reasonable', 'compensation', 'loss', 'damage', 'actual'],
  ['impossible', 'assess', 'calculate', 'difficult', 'prove', 'proof', 'sine', 'qua', 'non'],
  ['ongc', 'saw', 'pipes', 'oil', 'natural', 'gas', 'casing', 'delay', 'arbitral'],
  ['kailash', 'nath', 'dda', 'delhi', 'development', 'authority', 'auction', 'bid', 'windfall'],
  ['fateh', 'chand', 'balkishan', 'das', 'constitution', 'bench', 'vendee', 'sale', 'deed', '24000'],
  ['delaware', 'veil', 'piercing', 'pierce', 'corporate', 'alter', 'ego', 'llc', 'subsidiary'],
  ['undercapitalization', 'undercapitalized', 'capitalized', 'capitalization', 'insolvent', 'solvency'],
  ['single', 'economic', 'entity', 'instrumentality', 'sham', 'facade', 'siphoned', 'formalities'],
  ['fraud', 'injustice', 'unfairness', 'wallace', 'wood', 'netjets', 'lhc'],
  ['statute', 'limitations', 'malpractice', 'medical', 'dental', 'podiatric', 'cplr', '214-a', '214a'],
  ['new', 'york', '30', 'months', 'two', 'years', 'six', 'accrual', 'tolling'],
  ['continuous', 'treatment', 'borgia', 'foreign', 'object', 'surgical', 'discovery'],
  ['lavern', 'cancer', 'malignant', 'tumor', 'misdiagnosis', 'seven', 'repose'],
  ['chevron', 'deference', 'loper', 'bright', 'administrative', 'agency', 'apa', 'federal'],
  ['arbitration', 'conciliation', 'public', 'policy', 'patent', 'illegality', 'award'],
  ['breach', 'default', 'remedy', 'specific', 'performance', 'injunction', 'decree'],
];

const STOPWORDS = new Set([
  'the', 'is', 'at', 'which', 'on', 'and', 'a', 'an', 'in', 'to', 'of', 'for', 'with', 'by', 'from',
  'as', 'be', 'are', 'was', 'were', 'been', 'being', 'have', 'has', 'had', 'do', 'does', 'did',
  'what', 'when', 'where', 'how', 'why', 'who', 'whom', 'this', 'that', 'these', 'those', 'it', 'its',
  'or', 'under', 'regarding', 'about', 'can', 'may', 'shall', 'will', 'would', 'should', 'could',
  'compare', 'contrast', 'versus', 'vs', 'between',
]);

const NAMED_TERM_STOPWORDS = new Set([
  'Act', 'Article', 'Can', 'Compare', 'Could', 'Court', 'Courts', 'Defendant', 'Did', 'Does',
  'Explain', 'Friday', 'High', 'How', 'Is', 'January', 'February', 'March', 'April', 'May',
  'June', 'July', 'August', 'September', 'October', 'November', 'December', 'Monday', 'Plaintiff',
  'Please', 'Saturday', 'Section', 'Should', 'Sunday', 'Supreme', 'Tell', 'The', 'Thursday',
  'Tuesday', 'Under', 'Wednesday', 'What', 'When', 'Where', 'Which', 'Who', 'Why', 'Will', 'Would',
]);

export function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9§_-]+/g, ' ')
    .split(/\s+/)
    .filter((t) => t.length > 1 && !STOPWORDS.has(t));
}

function hasUnmatchedNamedTerm(query: string, corpusText: string): boolean {
  const namedTerms = query.match(/\b(?:[A-Z]{2,}|[A-Z][a-z]{2,})\b/g) ?? [];
  const corpusTokens = new Set(tokenize(corpusText));
  return namedTerms.some(
    (term) => !NAMED_TERM_STOPWORDS.has(term) && !corpusTokens.has(term.toLowerCase())
  );
}

function hasSufficientQueryCoverage(query: string, document: string): boolean {
  const queryTerms = [...new Set(tokenize(query))];
  if (queryTerms.length === 0) return false;

  const documentTokens = new Set(tokenize(document));
  const coveredTerms = queryTerms.filter((term) => {
    if (documentTokens.has(term)) return true;
    return [...documentTokens].some(
      (documentTerm) =>
        documentTerm.length >= 4 &&
        term.length >= 4 &&
        (documentTerm.startsWith(term.slice(0, 5)) || term.startsWith(documentTerm.slice(0, 5)))
    );
  });
  return coveredTerms.length / queryTerms.length >= 0.7;
}

export function computeLegalConceptVector(text: string): number[] {
  const tokens = tokenize(text);
  const tokenSet = new Set(tokens);
  const freq: Record<string, number> = {};
  for (const t of tokens) {
    freq[t] = (freq[t] || 0) + 1;
  }

  const vec = LEGAL_CONCEPT_DIMENSIONS.map((group) => {
    let score = 0;
    for (const term of group) {
      if (freq[term]) {
        score += 1 + Math.log(1 + freq[term]);
      } else {
        for (const tok of tokenSet) {
          if (tok.length >= 4 && (tok.startsWith(term) || term.startsWith(tok))) {
            score += 0.65;
          }
        }
      }
    }
    return score;
  });

  const hashBuckets = new Array(32).fill(0);
  for (const tok of tokens) {
    let h = 2166136261;
    for (let i = 0; i < tok.length; i++) {
      h ^= tok.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    const idx = Math.abs(h) % 32;
    hashBuckets[idx] += 1;
  }

  const full = [...vec, ...hashBuckets];
  const norm = Math.sqrt(full.reduce((acc, v) => acc + v * v, 0)) || 1;
  return full.map((v) => v / norm);
}

export function cosineSimilarity(a: number[], b: number[]): number {
  if (!a.length || !b.length || a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  if (normA === 0 || normB === 0) return 0;
  return Math.max(0, Math.min(1, dot / (Math.sqrt(normA) * Math.sqrt(normB))));
}

// BM25 Scorer
export function computeBM25Scores(query: string, docs: string[]): number[] {
  const queryTokens = tokenize(query);
  if (queryTokens.length === 0 || docs.length === 0) {
    return docs.map(() => 0);
  }

  const tokenizedDocs = docs.map((d) => tokenize(d));
  const avgdl =
    tokenizedDocs.reduce((acc, d) => acc + d.length, 0) / Math.max(1, tokenizedDocs.length);
  const k1 = 1.5;
  const b = 0.75;
  const N = docs.length;

  const rawScores = tokenizedDocs.map((docTokens) => {
    const freq: Record<string, number> = {};
    for (const t of docTokens) freq[t] = (freq[t] || 0) + 1;

    let score = 0;
    for (const qt of queryTokens) {
      let tf = freq[qt] || 0;
      if (tf === 0) {
        for (const dt of docTokens) {
          if (
            dt.length >= 4 &&
            qt.length >= 4 &&
            (dt.startsWith(qt.slice(0, 5)) || qt.startsWith(dt.slice(0, 5)))
          ) {
            tf += 0.5;
          }
        }
      }
      if (tf === 0) continue;

      let df = 0;
      for (const td of tokenizedDocs) {
        if (
          td.some(
            (tok) =>
              tok === qt ||
              (tok.length >= 4 && qt.length >= 4 && tok.startsWith(qt.slice(0, 5)))
          )
        ) {
          df++;
        }
      }
      const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5));
      const num = tf * (k1 + 1);
      const den = tf + k1 * (1 - b + b * (docTokens.length / Math.max(1, avgdl)));
      score += idf * (num / den);
    }
    return score;
  });

  return rawScores.map((raw, idx) => {
    if (raw <= 0) return 0;
    const docTokens = new Set(tokenizedDocs[idx]);
    let matchedQueryTerms = 0;
    for (const qt of queryTokens) {
      for (const dt of docTokens) {
        if (
          dt === qt ||
          (dt.length >= 4 &&
            qt.length >= 4 &&
            (dt.startsWith(qt.slice(0, 5)) || qt.startsWith(dt.slice(0, 5))))
        ) {
          matchedQueryTerms++;
          break;
        }
      }
    }
    const coverage = matchedQueryTerms / queryTokens.length;
    const squashed = raw / (raw + 2.2);
    return Math.min(0.98, Number((0.55 * coverage + 0.45 * squashed).toFixed(2)));
  });
}

// FR-1.4: Executive Summary Generation via Local Ollama with Strict Timeout (default 60s) & Extractive Page-1 Fallback
async function generateCaseSummary(
  caseName: string,
  pages: Array<{ page_number: number; text: string }>
): Promise<{ summary: string; mode: 'llm' | 'extractive_fallback' }> {
  const page1Text = pages[0]?.text || '';
  const extractiveFallback =
    page1Text
      .replace(/\s+/g, ' ')
      .trim()
      .split(/(?<=[.!?])\s+/)
      .slice(0, 3)
      .join(' ')
      .slice(0, 420) || `Indexed legal authority ${caseName}.`;

  const combinedPreview = pages
    .slice(0, 3)
    .map((p) => `[Page ${p.page_number}] ${p.text}`)
    .join('\n\n')
    .slice(0, 4000);

  const ollamaSummary = await callLocalLLMGenerate({
    prompt: `Summarize this judicial decision or legal text (${caseName}) in 2 concise sentences focusing on the statute/doctrine, key facts, and core legal holding:\n\n${combinedPreview}`,
    system: 'You are a concise legal case summarizer. Output only the 2-sentence summary.',
    timeoutMs: OLLAMA_SUMMARY_TIMEOUT_MS,
  });

  if (ollamaSummary && ollamaSummary.length > 20) {
    return { summary: ollamaSummary, mode: 'llm' };
  }

  return { summary: extractiveFallback, mode: 'extractive_fallback' };
}

export interface ClerkRAGEngineOptions {
  inMemory?: boolean;
  storePath?: string;
  seedDefault?: boolean;
}

export class ClerkRAGEngine {
  private store: PersistedIndexStore;
  private inMemory: boolean;
  private seedDefault: boolean;
  private storePath: string;
  private legacyStorePath: string;

  constructor(options: ClerkRAGEngineOptions = {}) {
    this.inMemory = Boolean(options.inMemory);
    this.seedDefault = options.seedDefault !== false;
    this.storePath = options.storePath || STORE_PATH;
    this.legacyStorePath = options.storePath
      ? `${options.storePath}.legacy`
      : LEGACY_STORE_PATH;
    this.store = this.loadOrInitializeStore();
  }

  private loadOrInitializeStore(): PersistedIndexStore {
    const sourcePath = this.inMemory
      ? null
      : fs.existsSync(this.storePath)
        ? this.storePath
        : fs.existsSync(this.legacyStorePath)
          ? this.legacyStorePath
          : null;

    if (sourcePath) {
      let parsed: PersistedStoreInput;
      try {
        parsed = JSON.parse(fs.readFileSync(sourcePath, 'utf-8')) as PersistedStoreInput;
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        throw new Error(`Failed to read local index at ${sourcePath}: ${detail}`);
      }

      const sourceCases = parsed.cases ?? parsed.legal_cases;
      const sourceChunks = parsed.chunks ?? parsed.legal_chunks;
      if (!Array.isArray(sourceCases) || !Array.isArray(sourceChunks)) {
        throw new Error(`Unsupported local index format at ${sourcePath}.`);
      }

      const migratedStore: PersistedIndexStore = {
        cases: sourceCases.map((record) => {
          const { embedding, ...rest } = record;
          return { ...rest, concept_vector: record.concept_vector ?? embedding };
        }),
        chunks: sourceChunks.map((record) => {
          const { embedding, ...rest } = record;
          return { ...rest, concept_vector: record.concept_vector ?? embedding };
        }),
        phrase_match_boost_enabled:
          parsed.phrase_match_boost_enabled ??
          parsed.reranker_enabled ??
          (process.env.CLERK_ENABLE_PHRASE_MATCH_BOOST === '1' ||
            process.env.CLERK_ENABLE_RERANK === '1'),
      };

      const needsMigration =
        sourcePath !== this.storePath ||
        parsed.cases === undefined ||
        parsed.chunks === undefined ||
        parsed.reranker_enabled !== undefined ||
        sourceCases.some((record) => 'embedding' in record);
      if (needsMigration) {
        this.saveStore(migratedStore);
      }
      return migratedStore;
    }

    const initialStore: PersistedIndexStore = {
      cases: [],
      chunks: [],
      phrase_match_boost_enabled:
        process.env.CLERK_ENABLE_PHRASE_MATCH_BOOST === '1' ||
        process.env.CLERK_ENABLE_RERANK === '1',
    };

    for (const doc of this.seedDefault ? LANDMARK_LEGAL_DOCUMENTS : []) {
      const caseName = sanitizeCaseName(doc.file_name);
      const chunks = chunkDocumentPages(caseName, doc.pages);
      const page1Summary =
        doc.pages[0]?.text
          .replace(/\s+/g, ' ')
          .trim()
          .split(/(?<=[.!?])\s+/)
          .slice(0, 3)
          .join(' ')
          .slice(0, 420) || caseName;

      const fullCaseText = `${caseName} ${page1Summary} ${doc.pages.map((p) => p.text).join(' ')}`;
      initialStore.cases.push({
        case_name: caseName,
        file_name: doc.file_name,
        page_count: doc.pages.length,
        chunk_count: chunks.length,
        summary: page1Summary,
        summary_mode: 'extractive_fallback',
        indexed_at: new Date().toISOString(),
        concept_vector: computeLegalConceptVector(fullCaseText),
      });

      for (const ch of chunks) {
        initialStore.chunks.push({
          ...ch,
          concept_vector: computeLegalConceptVector(`${ch.case_name} ${ch.text}`),
        });
      }
    }

    this.saveStore(initialStore);
    return initialStore;
  }

  private writeQueue: Promise<void> = Promise.resolve();

  private saveStore(storeToSave: PersistedIndexStore = this.store): void {
    if (this.inMemory) return;
    const serialized = JSON.stringify(storeToSave, null, 2);
    this.writeQueue = this.writeQueue
      .then(async () => {
        await fs.promises.mkdir(path.dirname(this.storePath), { recursive: true });
        await fs.promises.writeFile(this.storePath, serialized, 'utf-8');
      })
      .catch((err) => {
        console.error('Failed to persist local index:', err);
      });
  }

  public getStatus() {
    return {
      cases: this.store.cases.map(({ concept_vector, neural_embedding, embedding, ...rest }) => rest),
      total_cases: this.store.cases.length,
      total_chunks: this.store.chunks.length,
      phrase_match_boost_enabled: this.store.phrase_match_boost_enabled,
      contract_spec: {
        llm_model: OLLAMA_MODEL,
        retrieval_method: 'Legal-concept/hash vector plus BM25',
        index_sections: ['cases', 'page_chunks'],
        chunk_parameters: { target_words: TARGET_WORDS, overlap_words: OVERLAP_WORDS },
        routing: { ambiguity_threshold: AMBIGUITY_THRESHOLD, relevance_floor: RELEVANCE_FLOOR },
        phrase_match_boost_enabled: this.store.phrase_match_boost_enabled,
        llm_verifier_enabled: LLM_VERIFIER_ENABLED,
        ollama_base_url: OLLAMA_BASE_URL,
      },
    };
  }

  public getCaseChunks(caseName: string): LegalChunkRecord[] {
    return this.store.chunks
      .filter((c) => c.case_name === caseName)
      .map(({ concept_vector, neural_embedding, embedding, ...rest }) => rest);
  }

  public setPhraseMatchBoost(enabled: boolean) {
    this.store.phrase_match_boost_enabled = enabled;
    this.saveStore();
    return this.getStatus();
  }

  private async embedTextsWithSidecar(texts: string[]): Promise<number[][] | null> {
    if (this.inMemory || texts.length === 0) return null;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3000);
    try {
      const res = await fetch(`${PYTHON_SIDECAR_URL}/embed`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ texts }),
        signal: controller.signal,
      });
      clearTimeout(timer);
      if (!res.ok) return null;
      const data = (await res.json()) as { embeddings?: number[][] };
      if (!Array.isArray(data.embeddings) || data.embeddings.length !== texts.length) {
        return null;
      }
      return data.embeddings;
    } catch {
      clearTimeout(timer);
      return null;
    }
  }

  // FR-1.5: Atomic case replacement (`replace_case`)
  public async ingestDocuments(documents: LegalDocumentInput[]): Promise<{
    indexed_cases: LegalCaseRecord[];
    total_cases: number;
    total_chunks: number;
  }> {
    const indexedCases: LegalCaseRecord[] = [];

    for (const doc of documents) {
      const caseName = sanitizeCaseName(doc.file_name);
      const validPages = (doc.pages || []).filter((p) => p && p.text && p.text.trim().length > 0);
      if (validPages.length === 0) continue;

      const chunks = chunkDocumentPages(caseName, validPages);
      const { summary, mode } = await generateCaseSummary(caseName, validPages);

      this.store.cases = this.store.cases.filter((c) => c.case_name !== caseName);
      this.store.chunks = this.store.chunks.filter((c) => c.case_name !== caseName);

      const fullCaseText = `${caseName} ${summary} ${validPages.map((p) => p.text).join(' ')}`;
      const textsToEmbed = [
        fullCaseText.slice(0, 4000),
        ...chunks.map((ch) => `${ch.case_name} ${ch.text}`),
      ];
      const neuralEmbeddings = await this.embedTextsWithSidecar(textsToEmbed);

      const caseRecord: StoredCaseRecord = {
        case_name: caseName,
        file_name: doc.file_name,
        page_count: validPages.length,
        chunk_count: chunks.length,
        summary,
        summary_mode: mode,
        indexed_at: new Date().toISOString(),
        concept_vector: computeLegalConceptVector(fullCaseText),
        neural_embedding: neuralEmbeddings?.[0],
      };

      this.store.cases.push(caseRecord);

      for (let i = 0; i < chunks.length; i++) {
        const ch = chunks[i];
        this.store.chunks.push({
          ...ch,
          concept_vector: computeLegalConceptVector(`${ch.case_name} ${ch.text}`),
          neural_embedding: neuralEmbeddings?.[i + 1],
        });
      }

      const { concept_vector, neural_embedding, embedding, ...cleanRecord } = caseRecord;
      indexedCases.push(cleanRecord);
    }

    this.saveStore();
    return {
      indexed_cases: indexedCases,
      total_cases: this.store.cases.length,
      total_chunks: this.store.chunks.length,
    };
  }

  public deleteCase(caseName: string) {
    this.store.cases = this.store.cases.filter((c) => c.case_name !== caseName);
    this.store.chunks = this.store.chunks.filter((c) => c.case_name !== caseName);
    this.saveStore();
    return this.getStatus();
  }

  public clearAllCases() {
    this.store.cases = [];
    this.store.chunks = [];
    this.saveStore();
    return this.getStatus();
  }

  public async restoreDefaultDossier() {
    this.store.cases = [];
    this.store.chunks = [];
    await this.ingestDocuments(LANDMARK_LEGAL_DOCUMENTS);
    return this.getStatus();
  }

  // Stage 1: Case Shortlist Retrieval (FR-2.1)
  private retrieveStage1Cases(
    query: string,
    queryNeuralVec?: number[] | null
  ): ScoredCaseCandidate[] {
    if (this.store.cases.length === 0) return [];

    const queryVec = computeLegalConceptVector(query);
    const caseCorpusTexts = this.store.cases.map((c) => {
      const caseChunksText = this.store.chunks
        .filter((ch) => ch.case_name === c.case_name)
        .map((ch) => ch.text)
        .join(' ');
      return `${c.case_name.replace(/_/g, ' ')} ${c.summary} ${caseChunksText}`;
    });

    if (hasUnmatchedNamedTerm(query, caseCorpusTexts.join(' '))) return [];

    const bm25Scores = computeBM25Scores(query, caseCorpusTexts);

    const candidates: ScoredCaseCandidate[] = this.store.cases.map((c, idx) => {
      const caseVec = c.concept_vector || computeLegalConceptVector(caseCorpusTexts[idx]);
      const conceptSim = cosineSimilarity(queryVec, caseVec);
      const hasNeural =
        Boolean(queryNeuralVec) &&
        Array.isArray(c.neural_embedding) &&
        c.neural_embedding.length === queryNeuralVec!.length;
      const denseRaw = hasNeural
        ? 0.65 * cosineSimilarity(queryNeuralVec!, c.neural_embedding!) + 0.35 * conceptSim
        : conceptSim;
      const dense = Number(denseRaw.toFixed(2));
      const bm25 = Number(bm25Scores[idx].toFixed(2));
      const hybrid = hasSufficientQueryCoverage(query, caseCorpusTexts[idx])
        ? Number((0.55 * dense + 0.45 * bm25).toFixed(2))
        : 0;
      return {
        case_name: c.case_name,
        summary: c.summary,
        dense_score: dense,
        bm25_score: bm25,
        hybrid_score: hybrid,
      };
    });

    return candidates.sort((a, b) => b.hybrid_score - a.hybrid_score);
  }

  // Stage 2: Chunk Retrieval & Relevance Filtering (FR-2.2, FR-2.4)
  private retrieveStage2Chunks(
    query: string,
    targetCaseNames: string[],
    mode: 'FAST' | 'DEEP THINKING',
    queryNeuralVec?: number[] | null
  ): {
    allScoredChunks: ScoredChunkCandidate[];
    selectedChunks: ScoredChunkCandidate[];
    droppedCount: number;
  } {
    const candidateChunks = this.store.chunks.filter((ch) =>
      targetCaseNames.includes(ch.case_name)
    );

    if (candidateChunks.length === 0) {
      return { allScoredChunks: [], selectedChunks: [], droppedCount: 0 };
    }

    const queryVec = computeLegalConceptVector(query);
    const chunkTexts = candidateChunks.map(
      (ch) => `${ch.case_name.replace(/_/g, ' ')} ${ch.text}`
    );
    const bm25Scores = computeBM25Scores(query, chunkTexts);

    const scored: ScoredChunkCandidate[] = candidateChunks.map((ch, idx) => {
      const vec = ch.concept_vector || computeLegalConceptVector(chunkTexts[idx]);
      const conceptSim = cosineSimilarity(queryVec, vec);
      const hasNeural =
        Boolean(queryNeuralVec) &&
        Array.isArray(ch.neural_embedding) &&
        ch.neural_embedding.length === queryNeuralVec!.length;
      const denseRaw = hasNeural
        ? 0.65 * cosineSimilarity(queryNeuralVec!, ch.neural_embedding!) + 0.35 * conceptSim
        : conceptSim;
      const dense = Number(denseRaw.toFixed(2));
      const bm25 = Number(bm25Scores[idx].toFixed(2));
      let relevance = Number((0.52 * dense + 0.48 * bm25).toFixed(2));

      let phraseBoostScore: number | undefined;
      if (this.store.phrase_match_boost_enabled) {
        const qTokens = tokenize(query);
        const tLower = ch.text.toLowerCase();
        // Boost exact 2-gram or 3-gram query phrases present verbatim in the chunk
        let matchedBigrams = 0;
        for (let i = 0; i < qTokens.length - 1; i++) {
          const bigram = `${qTokens[i]} ${qTokens[i + 1]}`;
          if (tLower.includes(bigram)) {
            matchedBigrams++;
          }
        }
        const exactPhraseBoost = matchedBigrams >= 2 ? 0.08 : matchedBigrams === 1 ? 0.05 : 0.01;
        phraseBoostScore = Number(Math.min(0.99, relevance + exactPhraseBoost).toFixed(2));
        relevance = phraseBoostScore;
      }

      const passedFloor = relevance >= RELEVANCE_FLOOR;

      return {
        chunk_id: ch.chunk_id,
        case_name: ch.case_name,
        page_number: ch.page_number,
        chunk_index: ch.chunk_index,
        text: ch.text,
        word_count: ch.word_count,
        dense_score: dense,
        bm25_score: bm25,
        phrase_boost_score: phraseBoostScore,
        relevance_score: relevance,
        passed_floor: passedFloor,
        selected_for_context: false,
      };
    });

    scored.sort((a, b) => b.relevance_score - a.relevance_score);

    const droppedCount = scored.filter((c) => !c.passed_floor).length;
    const passingChunks = scored.filter((c) => c.passed_floor);

    const selectedIds = new Set<string>();
    if (mode === 'FAST') {
      for (const ch of passingChunks.slice(0, 4)) {
        selectedIds.add(ch.chunk_id);
      }
    } else {
      for (const caseName of targetCaseNames) {
        const casePassing = passingChunks.filter((c) => c.case_name === caseName).slice(0, 2);
        for (const ch of casePassing) {
          selectedIds.add(ch.chunk_id);
        }
      }
    }

    for (const ch of scored) {
      ch.selected_for_context = selectedIds.has(ch.chunk_id);
    }

    const selectedChunks = scored.filter((c) => c.selected_for_context);
    return { allScoredChunks: scored, selectedChunks, droppedCount };
  }

  // Layer 1: Deterministic Citation Matching (FR-3.1) & Layer 1b: Body Length Check (FR-3.2)
  private verifyDeterministicLayers(
    rawOutput: string,
    contextChunks: ScoredChunkCandidate[]
  ): {
    bodyMarkdown: string;
    sourcesLine: string;
    layer1: LayerVerificationReport['layer1_deterministic_citations'];
    layer1b: LayerVerificationReport['layer1b_body_length'];
  } {
    const sourcesMatch = rawOutput.match(/Sources:\s*([^\n]+)$/im);
    if (!sourcesMatch) {
      return {
        bodyMarkdown: rawOutput.trim(),
        sourcesLine: '',
        layer1: {
          passed: false,
          extracted_citations: [],
          failure_reason: 'Missing mandatory "Sources: Case_Name, Page X" footer.',
        },
        layer1b: {
          passed: false,
          word_count: 0,
          min_required: BODY_MIN_WORDS,
        },
      };
    }

    const sourcesLine = `Sources: ${sourcesMatch[1].trim()}`;
    const bodyMarkdown = rawOutput.slice(0, sourcesMatch.index).trim();
    const bodyWords = bodyMarkdown
      .replace(/[#*_`>-]/g, ' ')
      .split(/\s+/)
      .filter(Boolean);

    const layer1bPassed = bodyWords.length >= BODY_MIN_WORDS;

    const rawPairs = sourcesMatch[1]
      .replace(/\.$/, '')
      .split(';')
      .map((s) => s.trim())
      .filter(Boolean);

    const extractedCitations: CitedAuthority[] = [];
    for (const pair of rawPairs) {
      const m = pair.match(/^([a-zA-Z0-9_.-]+)\s*,\s*Page\s*(\d+)/i);
      if (m) {
        const citedCase = m[1].trim();
        const citedPage = parseInt(m[2], 10);
        const matchingChunk = contextChunks.find(
          (ch) =>
            ch.case_name.toLowerCase() === citedCase.toLowerCase() &&
            ch.page_number === citedPage
        );
        extractedCitations.push({
          case_name: matchingChunk ? matchingChunk.case_name : citedCase,
          page_number: citedPage,
          valid_in_context: Boolean(matchingChunk),
          matched_chunk_id: matchingChunk?.chunk_id,
        });
      } else {
        extractedCitations.push({
          case_name: pair,
          page_number: -1,
          valid_in_context: false,
        });
      }
    }

    const allValid =
      extractedCitations.length > 0 && extractedCitations.every((c) => c.valid_in_context);

    return {
      bodyMarkdown,
      sourcesLine,
      layer1: {
        passed: allValid,
        extracted_citations: extractedCitations,
        failure_reason: allValid
          ? undefined
          : 'One or more cited (Case_Name, Page X) pairs do not exist in the retrieved chunk context.',
      },
      layer1b: {
        passed: layer1bPassed,
        word_count: bodyWords.length,
        min_required: BODY_MIN_WORDS,
      },
    };
  }

  // Layer 2: Claim Groundedness Verifier (Deterministic by default for <30s latency; optional Ollama verifier via CLERK_ENABLE_LLM_VERIFIER=1)
  private async verifyLayer2Groundedness(
    query: string,
    bodyMarkdown: string,
    contextChunks: ScoredChunkCandidate[],
    isRetry: boolean = false,
    extractiveOnly: boolean = false
  ): Promise<LayerVerificationReport['layer2_llm_groundedness']> {
    const contextText = contextChunks
      .map((c) => `[${c.case_name}, Page ${c.page_number}]: ${c.text}`)
      .join('\n\n');
    const retrievedText = contextChunks.map((chunk) => chunk.text).join('\n\n');
    const criticalIssues = detectCriticalVerificationIssues(bodyMarkdown, retrievedText);
    if (criticalIssues.length > 0) {
      return {
        passed: false,
        supported_claims: [],
        unsupported_claims: criticalIssues,
        reasoning: 'Deterministic numeric, statutory-reference, or negation check failed against retrieved chunks.',
      };
    }

    if (LLM_VERIFIER_ENABLED && !extractiveOnly) {
      const verifierTimeout = isRetry
        ? OLLAMA_RETRY_VERIFIER_TIMEOUT_MS
        : OLLAMA_VERIFIER_TIMEOUT_MS;

      const ollamaVerifyRaw = await callLocalLLMGenerate({
        prompt: `Assess whether every factual assertion in the CANDIDATE ANSWER is explicitly supported by the EXCERPTED CHUNKS.
Return ONLY a valid JSON object matching this exact schema:
{"passed": boolean, "supported_claims": ["string"], "unsupported_claims": ["string"], "reasoning": "string"}

USER QUERY: ${query}

EXCERPTED CHUNKS:
${contextText}

CANDIDATE ANSWER:
${bodyMarkdown}`,
        system:
          'You are Layer 2 of the Clerk Legal Verification Pipeline running on local Ollama. Output strictly JSON.',
        timeoutMs: verifierTimeout,
        jsonFormat: true,
      });

      if (ollamaVerifyRaw) {
        try {
          const parsed = JSON.parse(ollamaVerifyRaw);
          if (typeof parsed.passed === 'boolean') {
            return {
              passed: parsed.passed,
              supported_claims: Array.isArray(parsed.supported_claims)
                ? parsed.supported_claims
                : [],
              unsupported_claims: Array.isArray(parsed.unsupported_claims)
                ? parsed.unsupported_claims
                : [],
              reasoning:
                parsed.reasoning ||
                `Verified by local Ollama (${OLLAMA_MODEL}) against retrieved chunk context.`,
            };
          }
        } catch {
          // Fall through to deterministic token-overlap claim verifier
        }
      }
    }

    // Deterministic local claim overlap verifier fallback (when Ollama is offline or times out)
    const chunkTokens = new Set(tokenize(contextText));
    const sentences = bodyMarkdown
      .replace(/###\s*Answer/gi, '')
      .split(/(?<=[.!?])\s+/)
      .map((s) => s.trim())
      .filter((s) => s.length > 20);

    const supported: string[] = [];
    const unsupported: string[] = [];

    for (const s of sentences) {
      const sTokens = tokenize(s);
      if (sTokens.length === 0) continue;
      const hits = sTokens.filter((t) => chunkTokens.has(t)).length;
      const ratio = hits / sTokens.length;
      if (ratio >= 0.45) {
        supported.push(s.slice(0, 140));
      } else {
        unsupported.push(s.slice(0, 140));
      }
    }

    const passed = supported.length > 0 && unsupported.length === 0;
    return {
      passed,
      supported_claims: supported.slice(0, 4),
      unsupported_claims: unsupported,
      reasoning: passed
        ? 'All substantive claims verified deterministically against excerpted chunk tokens and statutory references.'
        : 'Detected claims lacking sufficient lexical and doctrinal grounding in retrieved chunks.',
    };
  }

  // Synthesize Grounded Answer via Local Ollama (`qwen2.5:7b-instruct`) with Quote-Anchored Prompt & Extractive Fallback
  private async synthesizeFromChunks(
    query: string,
    chunks: ScoredChunkCandidate[],
    isRetry: boolean = false,
    extractiveOnly: boolean = false,
    onToken?: (token: string) => void
  ): Promise<string> {
    const contextFormatted = chunks
      .map((c) => `AUTHORITY: ${c.case_name} | PAGE: ${c.page_number}\nEXCERPT: ${c.text}`)
      .join('\n\n---\n\n');

    const validSourcesList = Array.from(
      new Set(chunks.map((c) => `${c.case_name}, Page ${c.page_number}`))
    ).join('; ');

    if (!extractiveOnly) {
      const queryTimeout = isRetry ? OLLAMA_RETRY_QUERY_TIMEOUT_MS : OLLAMA_QUERY_TIMEOUT_MS;

      const prompt = `Synthesize a concise, formal legal memorandum answering the user's question ONLY using the provided EXCERPTS.

STRICT CONTRACT RULES:
1. Begin the response with "### Answer".
2. Anchor every key legal point in short verbatim quotes ("...") from the EXCERPTS. Do NOT extrapolate or invent facts, rules, case names, or page numbers.
3. The body before "Sources:" MUST be at least 35 words long and stay under 200 words.
4. End your response on a new final line with the exact format:
Sources: ${validSourcesList}
${
  isRetry
    ? 'CRITICAL RETRY INSTRUCTION: Your previous draft failed verification. Ensure every single sentence is strictly supported by the excerpts and copy the exact Sources: line.'
    : ''
}

USER QUESTION:
${query}

RETRIEVED EXCERPTS:
${contextFormatted}`;

      const ollamaResponse = await callLocalLLMGenerate({
        prompt,
        system: `You are Clerk (${OLLAMA_MODEL}), a legal research assistant. Use only the retrieved excerpts, quote key phrases verbatim, and say when they do not support an answer.`,
        timeoutMs: queryTimeout,
        onToken,
      });

      if (ollamaResponse && ollamaResponse.length > 20) {
        let text = ollamaResponse.trim();
        if (!/Sources:\s*[^\n]+$/im.test(text)) {
          text = `${text}\n\nSources: ${validSourcesList}.`;
        }
        return text;
      }
    }

    // Local Deterministic Extractive Legal Synthesis Fallback (when Ollama daemon is offline)
    const groupedByCase: Record<string, ScoredChunkCandidate[]> = {};
    for (const ch of chunks) {
      groupedByCase[ch.case_name] = groupedByCase[ch.case_name] || [];
      groupedByCase[ch.case_name].push(ch);
    }

    const paragraphs: string[] = ['### Answer'];
    for (const [caseName, caseChunks] of Object.entries(groupedByCase)) {
      const displayTitle = caseName.replace(/_/g, ' ');
      const excerpts = caseChunks.map((c) => c.text.trim()).join(' ');
      const keySentences = excerpts
        .split(/(?<=[.!?])\s+/)
        .filter((s) => s.length > 25)
        .slice(0, 4)
        .join(' ');
      paragraphs.push(`**${displayTitle}:** ${keySentences}`);
    }

    paragraphs.push(`Sources: ${validSourcesList}.`);
    return paragraphs.join('\n\n');
  }

  public async executeQuery(params: {
    query: string;
    mode: RetrievalMode;
    forceFast?: boolean;
    extractiveOnly?: boolean;
    onProgress?: (step: 1 | 2 | 3) => void;
    onToken?: (token: string) => void;
  }): Promise<QueryExecutionResponse> {
    const startTime = Date.now();
    const { query, mode, forceFast, extractiveOnly = false, onProgress, onToken } = params;
    const queryId = `q-${Date.now()}`;

    const hasAnyNeuralEmbeddings = this.store.cases.some((c) =>
      Array.isArray(c.neural_embedding)
    );
    const queryNeuralVec = hasAnyNeuralEmbeddings
      ? (await this.embedTextsWithSidecar([query]))?.[0] ?? null
      : null;

    const stage1Shortlist = this.retrieveStage1Cases(query, queryNeuralVec);
    onProgress?.(1);

    if (stage1Shortlist.length === 0 || stage1Shortlist[0].hybrid_score < RELEVANCE_FLOOR) {
      const stage2Empty = this.retrieveStage2Chunks(
        query,
        stage1Shortlist.slice(0, 2).map((c) => c.case_name),
        'FAST',
        queryNeuralVec
      );
      onProgress?.(2);
      onProgress?.(3);
      return {
        query_id: queryId,
        query,
        requested_mode: mode,
        executed_mode: 'FAST',
        status: 'INSUFFICIENT',
        verified: false,
        answer: FALLBACK_STRING,
        body_markdown: FALLBACK_STRING,
        sources_line: '',
        citations: [],
        stage1_shortlist: stage1Shortlist.slice(0, 4),
        stage2_chunks: stage2Empty.allScoredChunks.slice(0, 4),
        dropped_below_floor_count: stage2Empty.droppedCount,
        verification_report: {
          layer1_deterministic_citations: {
            passed: false,
            extracted_citations: [],
            failure_reason:
              'All candidate chunks fell below the relevance floor (0.40). insufficient_cases = True.',
          },
          layer1b_body_length: {
            passed: false,
            word_count: 0,
            min_required: BODY_MIN_WORDS,
          },
          layer2_llm_groundedness: {
            passed: false,
            supported_claims: [],
            unsupported_claims: [],
            reasoning:
              'Fail-closed triggered prior to generation because no indexed authority met the 0.40 relevance threshold.',
          },
          retry_attempted: false,
        },
        stepper_messages: {
          retrieve: `Ranked ${stage1Shortlist.length} indexed cases; top candidate scored ${stage1Shortlist[0]?.hybrid_score.toFixed(2) ?? '0.00'}.`,
          grade: `${stage2Empty.droppedCount} retrieved passages fell below the relevance floor (${RELEVANCE_FLOOR}); insufficient_cases = True.`,
          verify: 'Fail-closed safety contract enforced: returning § INSUFFICIENT fallback.',
        },
        latency_ms: Date.now() - startTime,
        timestamp: new Date().toISOString(),
        contract_spec: this.getStatus().contract_spec,
      };
    }

    const rank1 = stage1Shortlist[0];
    const rank2 = stage1Shortlist[1];
    const scoreDelta = rank2
      ? Number(Math.abs(rank1.hybrid_score - rank2.hybrid_score).toFixed(2))
      : 1.0;

    const isAmbiguous =
      Boolean(rank2) &&
      rank2.hybrid_score >= RELEVANCE_FLOOR &&
      scoreDelta <= AMBIGUITY_THRESHOLD;

    const competingCases = stage1Shortlist.filter(
      (c) =>
        c.hybrid_score >= RELEVANCE_FLOOR &&
        rank1.hybrid_score - c.hybrid_score <= AMBIGUITY_THRESHOLD + 0.04
    );

    const ambiguityAlert: AmbiguityAlert | undefined = isAmbiguous
      ? {
          detected: true,
          score_delta: scoreDelta,
          threshold: AMBIGUITY_THRESHOLD,
          top_cases: competingCases,
          explanation: `Competing precedents detected: ${competingCases
            .map((c) => `${c.case_name} (${c.hybrid_score.toFixed(2)})`)
            .join(' vs. ')} have a score margin of Δ = ${scoreDelta.toFixed(2)} ≤ ${AMBIGUITY_THRESHOLD.toFixed(2)} ambiguity threshold.`,
        }
      : undefined;

    let executedMode: 'FAST' | 'DEEP THINKING' = 'FAST';
    let autoRoutedReason: string | undefined;

    if (mode === 'DEEP THINKING') {
      executedMode = 'DEEP THINKING';
    } else if (mode === 'AUTO') {
      if (isAmbiguous) {
        executedMode = 'DEEP THINKING';
        autoRoutedReason = `Auto-Router detected competing precedents (Δ = ${scoreDelta.toFixed(2)} ≤ 0.10) and automatically switched to Deep Thinking per-case isolation.`;
      } else {
        executedMode = 'FAST';
        autoRoutedReason = `Auto-Router confirmed clear single-case dominance (Δ = ${scoreDelta.toFixed(2)} > 0.10) and routed to Fast Mode.`;
      }
    } else {
      executedMode = 'FAST';
    }

    // FAST MODE
    if (executedMode === 'FAST') {
      const targetCases = [rank1.case_name];
      const stage2 = this.retrieveStage2Chunks(query, targetCases, 'FAST', queryNeuralVec);
      onProgress?.(2);

      if (stage2.selectedChunks.length === 0) {
        onProgress?.(3);
        return {
          query_id: queryId,
          query,
          requested_mode: mode,
          executed_mode: 'FAST',
          auto_routed_reason: autoRoutedReason,
          ambiguity_alert: ambiguityAlert,
          status: 'INSUFFICIENT',
          verified: false,
          answer: FALLBACK_STRING,
          body_markdown: FALLBACK_STRING,
          sources_line: '',
          citations: [],
          stage1_shortlist: stage1Shortlist.slice(0, 4),
          stage2_chunks: stage2.allScoredChunks,
          dropped_below_floor_count: stage2.droppedCount,
          verification_report: {
            layer1_deterministic_citations: {
              passed: false,
              extracted_citations: [],
              failure_reason: 'All retrieved chunks fell below the 0.40 relevance floor.',
            },
            layer1b_body_length: { passed: false, word_count: 0, min_required: BODY_MIN_WORDS },
            layer2_llm_groundedness: {
              passed: false,
              supported_claims: [],
              unsupported_claims: [],
              reasoning: 'No chunks passed the relevance filter.',
            },
            retry_attempted: false,
          },
          stepper_messages: {
            retrieve: `Shortlisted ${rank1.case_name} (${rank1.hybrid_score.toFixed(2)}).`,
            grade: `All ${stage2.droppedCount} passages fell below relevance floor (0.40).`,
            verify: 'Fail-closed fallback triggered (§ INSUFFICIENT).',
          },
          latency_ms: Date.now() - startTime,
          timestamp: new Date().toISOString(),
          contract_spec: this.getStatus().contract_spec,
        };
      }

      onProgress?.(3);
      let rawDraft = await this.synthesizeFromChunks(
        query,
        stage2.selectedChunks,
        false,
        extractiveOnly,
        onToken
      );
      let detCheck = this.verifyDeterministicLayers(rawDraft, stage2.selectedChunks);
      let layer2Check = await this.verifyLayer2Groundedness(
        query,
        detCheck.bodyMarkdown,
        stage2.selectedChunks,
        false,
        extractiveOnly
      );
      let retryAttempted = false;

      if (
        (!detCheck.layer1.passed || !detCheck.layer1b.passed || !layer2Check.passed) &&
        !extractiveOnly &&
        Date.now() - startTime < TOTAL_BUDGET_CAP_MS
      ) {
        retryAttempted = true;
        rawDraft = await this.synthesizeFromChunks(
          query,
          stage2.selectedChunks,
          true,
          extractiveOnly,
          onToken
        );
        detCheck = this.verifyDeterministicLayers(rawDraft, stage2.selectedChunks);
        layer2Check = await this.verifyLayer2Groundedness(
          query,
          detCheck.bodyMarkdown,
          stage2.selectedChunks,
          true,
          extractiveOnly
        );
      }

      const verified =
        detCheck.layer1.passed && detCheck.layer1b.passed && layer2Check.passed;
      const finalStatus: VerificationStatus = verified ? 'VERIFIED' : 'UNVERIFIED';
      const finalAnswer = verified
        ? `${detCheck.bodyMarkdown}\n\n${detCheck.sourcesLine}`
        : FALLBACK_STRING;

      return {
        query_id: queryId,
        query,
        requested_mode: mode,
        executed_mode: 'FAST',
        auto_routed_reason: autoRoutedReason,
        ambiguity_alert: ambiguityAlert,
        requires_ambiguity_confirmation: isAmbiguous && !forceFast,
        status: finalStatus,
        verified,
        answer: finalAnswer,
        body_markdown: verified ? detCheck.bodyMarkdown : FALLBACK_STRING,
        sources_line: verified ? detCheck.sourcesLine : '',
        citations: detCheck.layer1.extracted_citations,
        stage1_shortlist: stage1Shortlist.slice(0, 4),
        stage2_chunks: stage2.allScoredChunks,
        dropped_below_floor_count: stage2.droppedCount,
        verification_report: {
          layer1_deterministic_citations: detCheck.layer1,
          layer1b_body_length: detCheck.layer1b,
          layer2_llm_groundedness: layer2Check,
          retry_attempted: retryAttempted,
        },
        stepper_messages: {
          retrieve: isAmbiguous
            ? `Competing precedents detected (Δ = ${scoreDelta.toFixed(2)} ≤ 0.10); Fast Mode restricted to top authority ${rank1.case_name}.`
            : `Shortlisted ${rank1.case_name} (${rank1.hybrid_score.toFixed(2)}) with clear dominance (Δ = ${scoreDelta.toFixed(2)} > 0.10).`,
          grade: `${stage2.selectedChunks.length} of ${stage2.allScoredChunks.length} chunks passed the relevance floor (≥ 0.40); capped at Top-4.`,
          verify: verified
            ? `Passed 3-Layer Verification: citation matching (${detCheck.layer1.extracted_citations.length} cited), body length (${detCheck.layer1b.word_count}w ≥ 15w), and groundedness.`
            : 'Failed verification contract after bounded retry; fail-closed fallback returned.',
        },
        latency_ms: Date.now() - startTime,
        timestamp: new Date().toISOString(),
        contract_spec: this.getStatus().contract_spec,
      };
    }

    // DEEP THINKING MODE: Per-Case Isolation (FR-3.5)
    const deepCases = stage1Shortlist
      .filter((c) => c.hybrid_score >= RELEVANCE_FLOOR)
      .slice(0, 3);
    const deepCaseNames = deepCases.map((c) => c.case_name);
    const stage2Deep = this.retrieveStage2Chunks(
      query,
      deepCaseNames,
      'DEEP THINKING',
      queryNeuralVec
    );
    onProgress?.(2);

    const perCaseResults: PerCaseIsolationResult[] = [];
    const verifiedSections: string[] = [];
    const allVerifiedCitations: CitedAuthority[] = [];
    const allSupportedClaims: string[] = [];
    const allUnsupportedClaims: string[] = [];
    let anyRetryAttempted = false;

    onProgress?.(3);
    for (const candidate of deepCases) {
      if (Date.now() - startTime >= TOTAL_BUDGET_CAP_MS) break;

      const caseChunks = stage2Deep.selectedChunks.filter(
        (c) => c.case_name === candidate.case_name
      );
      if (caseChunks.length === 0) {
        perCaseResults.push({
          case_name: candidate.case_name,
          score: candidate.hybrid_score,
          verified: false,
          status: 'INSUFFICIENT',
          section_markdown: 'No chunks passed relevance floor (0.40).',
          citations: [],
          chunks_used: [],
        });
        continue;
      }

      let rawCaseDraft = await this.synthesizeFromChunks(
        query,
        caseChunks,
        false,
        extractiveOnly,
        onToken
      );
      let detCase = this.verifyDeterministicLayers(rawCaseDraft, caseChunks);
      let l2Case = await this.verifyLayer2Groundedness(
        query,
        detCase.bodyMarkdown,
        caseChunks,
        false,
        extractiveOnly
      );

      if (
        (!detCase.layer1.passed || !detCase.layer1b.passed || !l2Case.passed) &&
        !extractiveOnly &&
        Date.now() - startTime < TOTAL_BUDGET_CAP_MS
      ) {
        anyRetryAttempted = true;
        rawCaseDraft = await this.synthesizeFromChunks(
          query,
          caseChunks,
          true,
          extractiveOnly,
          onToken
        );
        detCase = this.verifyDeterministicLayers(rawCaseDraft, caseChunks);
        l2Case = await this.verifyLayer2Groundedness(
          query,
          detCase.bodyMarkdown,
          caseChunks,
          true,
          extractiveOnly
        );
      }

      const casePassed =
        detCase.layer1.passed && detCase.layer1b.passed && l2Case.passed;
      const cleanedSection = detCase.bodyMarkdown.replace(/^###\s*Answer\s*/i, '').trim();

      perCaseResults.push({
        case_name: candidate.case_name,
        score: candidate.hybrid_score,
        verified: casePassed,
        status: casePassed ? 'VERIFIED' : 'UNVERIFIED',
        section_markdown: cleanedSection,
        citations: detCase.layer1.extracted_citations,
        chunks_used: caseChunks,
      });

      if (casePassed) {
        verifiedSections.push(
          `#### Authority: *${candidate.case_name.replace(/_/g, ' ')}* (Relevance: ${candidate.hybrid_score.toFixed(2)})\n${cleanedSection}`
        );
        for (const cit of detCase.layer1.extracted_citations) {
          if (
            !allVerifiedCitations.some(
              (existing) =>
                existing.case_name === cit.case_name &&
                existing.page_number === cit.page_number
            )
          ) {
            allVerifiedCitations.push(cit);
          }
        }
        allSupportedClaims.push(...l2Case.supported_claims);
      } else {
        allUnsupportedClaims.push(...l2Case.unsupported_claims);
      }
    }

    if (verifiedSections.length === 0) {
      return {
        query_id: queryId,
        query,
        requested_mode: mode,
        executed_mode: 'DEEP THINKING',
        auto_routed_reason: autoRoutedReason,
        ambiguity_alert: ambiguityAlert,
        status: 'UNVERIFIED',
        verified: false,
        answer: FALLBACK_STRING,
        body_markdown: FALLBACK_STRING,
        sources_line: '',
        citations: [],
        stage1_shortlist: stage1Shortlist.slice(0, 4),
        stage2_chunks: stage2Deep.allScoredChunks,
        dropped_below_floor_count: stage2Deep.droppedCount,
        per_case_results: perCaseResults,
        verification_report: {
          layer1_deterministic_citations: {
            passed: false,
            extracted_citations: [],
            failure_reason: 'No isolated case section passed all 3 verification layers.',
          },
          layer1b_body_length: { passed: false, word_count: 0, min_required: BODY_MIN_WORDS },
          layer2_llm_groundedness: {
            passed: false,
            supported_claims: [],
            unsupported_claims: allUnsupportedClaims,
            reasoning: 'All per-case isolated syntheses failed verification.',
          },
          retry_attempted: anyRetryAttempted,
        },
        stepper_messages: {
          retrieve: `Evaluated ${deepCases.length} shortlisted authorities in isolated Deep Thinking pipeline.`,
          grade: `${stage2Deep.selectedChunks.length} chunks passed the relevance floor (≥ 0.40); capped at Top-2 per case.`,
          verify: 'All isolated authorities failed verification; fail-closed fallback returned.',
        },
        latency_ms: Date.now() - startTime,
        timestamp: new Date().toISOString(),
        contract_spec: this.getStatus().contract_spec,
      };
    }

    const combinedBody = `### Answer\n\n${verifiedSections.join('\n\n')}`;
    const combinedSourcesLine = `Sources: ${allVerifiedCitations
      .map((c) => `${c.case_name}, Page ${c.page_number}`)
      .join('; ')}.`;
    const combinedWords = combinedBody.split(/\s+/).filter(Boolean).length;

    return {
      query_id: queryId,
      query,
      requested_mode: mode,
      executed_mode: 'DEEP THINKING',
      auto_routed_reason: autoRoutedReason,
      ambiguity_alert: ambiguityAlert,
      status: 'VERIFIED',
      verified: true,
      answer: `${combinedBody}\n\n${combinedSourcesLine}`,
      body_markdown: combinedBody,
      sources_line: combinedSourcesLine,
      citations: allVerifiedCitations,
      stage1_shortlist: stage1Shortlist.slice(0, 4),
      stage2_chunks: stage2Deep.allScoredChunks,
      dropped_below_floor_count: stage2Deep.droppedCount,
      per_case_results: perCaseResults,
      verification_report: {
        layer1_deterministic_citations: {
          passed: true,
          extracted_citations: allVerifiedCitations,
        },
        layer1b_body_length: {
          passed: combinedWords >= BODY_MIN_WORDS,
          word_count: combinedWords,
          min_required: BODY_MIN_WORDS,
        },
        layer2_llm_groundedness: {
          passed: true,
          supported_claims: allSupportedClaims.slice(0, 6),
          unsupported_claims: [],
          reasoning: `Per-case isolated generation and verification succeeded across ${verifiedSections.length} of ${deepCases.length} shortlisted authorities without precedent blending.`,
        },
        retry_attempted: anyRetryAttempted,
      },
      stepper_messages: {
        retrieve: `Isolated ${deepCases.length} shortlisted authorities (${deepCaseNames.join(', ')}) for multi-case comparison.`,
        grade: `${stage2Deep.selectedChunks.length} passages passed the relevance floor (≥ 0.40); ${stage2Deep.droppedCount} dropped; capped at Top-2 per case.`,
        verify: `Verified ${verifiedSections.length}/${deepCases.length} isolated case syntheses across Layer 1 citations, Layer 1b length (${combinedWords}w), and Layer 2 groundedness.`,
      },
      latency_ms: Date.now() - startTime,
      timestamp: new Date().toISOString(),
      contract_spec: this.getStatus().contract_spec,
    };
  }
}

export const clerkRagEngine = new ClerkRAGEngine();
