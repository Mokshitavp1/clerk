import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  BODY_MIN_WORDS,
  ClerkRAGEngine,
  FALLBACK_STRING,
  chunkDocumentPages,
  computeBM25Scores,
  computeLegalConceptVector,
  cosineSimilarity,
  detectCriticalVerificationIssues,
  sanitizeCaseName,
  tokenize,
} from './ragEngine.ts';

const testEngine = new ClerkRAGEngine({ inMemory: true });

describe('sanitizeCaseName', () => {
  it('sanitizes filenames into clean case identifiers', () => {
    assert.equal(sanitizeCaseName('ONGC vs. Saw Pipes (2003).pdf'), 'ONGC_vs_Saw_Pipes_2003');
    assert.equal(sanitizeCaseName('  ---  .pdf'), '---');
    assert.equal(sanitizeCaseName('$$$.pdf'), 'Untitled_Case');
  });
});

describe('chunkDocumentPages', () => {
  it('preserves 1-indexed pages and applies 200-word sliding window with 25-word overlap', () => {
    const words = Array.from({ length: 420 }, (_, i) => `word${i + 1}`).join(' ');
    const chunks = chunkDocumentPages('Test_Case', [
      { page_number: 1, text: '' },
      { page_number: 3, text: words },
    ]);

    assert.equal(chunks.length, 3);
    assert.equal(chunks[0].page_number, 3);
    assert.equal(chunks[0].chunk_index, 0);
    assert.equal(chunks[0].word_count, 200);

    // Stride is 200 - 25 = 175, so chunk 1 starts at word176
    assert.equal(chunks[1].chunk_index, 1);
    assert.equal(chunks[1].word_count, 200);
    assert.ok(chunks[1].text.startsWith('word176 '));

    // Chunk 2 starts at word351 -> 70 words remaining
    assert.equal(chunks[2].chunk_index, 2);
    assert.equal(chunks[2].word_count, 70);
    assert.ok(chunks[2].text.startsWith('word351 '));
  });

  it('keeps distinct short paragraphs together up to 200 words without splitting mid-clause', () => {
    const p1 = Array.from({ length: 80 }, (_, i) => `alpha${i}`).join(' ');
    const p2 = Array.from({ length: 80 }, (_, i) => `beta${i}`).join(' ');
    const p3 = Array.from({ length: 80 }, (_, i) => `gamma${i}`).join(' ');
    const chunks = chunkDocumentPages('Clause_Case', [
      { page_number: 2, text: `${p1}\n\n${p2}\n\n${p3}` },
    ]);

    assert.equal(chunks.length, 2);
    assert.equal(chunks[0].word_count, 160);
    assert.ok(chunks[0].text.includes('beta79'));
    assert.ok(chunks[1].text.includes('gamma0'));
  });
});

describe('retrieval scoring primitives', () => {
  it('tokenizes legal text and removes stopwords', () => {
    const tokens = tokenize('What is the standard under Section 74 of the Contract Act?');
    assert.ok(tokens.includes('section'));
    assert.ok(tokens.includes('74'));
    assert.ok(tokens.includes('contract'));
    assert.ok(!tokens.includes('the'));
    assert.ok(!tokens.includes('what'));
  });

  it('ranks matching legal documents higher via concept vector and BM25', () => {
    const q = 'Delaware corporate veil piercing undercapitalization';
    const d1 = 'Delaware court alter ego corporate veil piercing and undercapitalization';
    const d2 = 'New York medical malpractice statute of limitations CPLR 214-a';

    const qVec = computeLegalConceptVector(q);
    const sim1 = cosineSimilarity(qVec, computeLegalConceptVector(d1));
    const sim2 = cosineSimilarity(qVec, computeLegalConceptVector(d2));
    assert.ok(sim1 > sim2, `Expected sim1 (${sim1}) > sim2 (${sim2})`);

    const [bm1, bm2] = computeBM25Scores(q, [d1, d2]);
    assert.ok(bm1 > bm2, `Expected bm1 (${bm1}) > bm2 (${bm2})`);
  });
});

describe('deterministic critical-reference verification', () => {
  it('rejects altered durations and truncated section references', () => {
    const issues = detectCriticalVerificationIssues(
      'The claim must be brought within 36 months under CPLR § 214.',
      'The claim must be brought within 30 months under CPLR § 214-a.'
    );
    assert.ok(issues.some((issue) => issue.includes('36 months')));
    assert.ok(issues.some((issue) => issue.includes('§ 214')));
    assert.ok(
      detectCriticalVerificationIssues(
        'The filing period is thirty-six months.',
        'The filing period is thirty months.'
      ).some((issue) => issue.includes('thirty-six months'))
    );
  });

  it('accepts numerical and statutory references that occur verbatim in retrieved text', () => {
    const issues = detectCriticalVerificationIssues(
      'The period is 30 months under CPLR § 214-a.',
      'Medical malpractice claims have a 30 months period under CPLR § 214-a.'
    );
    assert.deepEqual(issues, []);
  });

  it('flags an omitted negation in a closely matching legal claim', () => {
    const issues = detectCriticalVerificationIssues(
      'Undercapitalization alone is sufficient to pierce the corporate veil.',
      'Undercapitalization alone is insufficient to pierce the corporate veil without fraud.'
    );
    assert.ok(issues.some((issue) => issue.includes('negation')));

    const addedNegation = detectCriticalVerificationIssues(
      'Undercapitalization alone is not sufficient to pierce the corporate veil.',
      'Undercapitalization alone is sufficient to pierce the corporate veil.'
    );
    assert.ok(addedNegation.some((issue) => issue.includes('negation')));
  });
});

describe('ClerkRAGEngine.executeQuery', () => {
  it('supports empty isolated matter indexes and reports actual query-stage progress', async () => {
    const isolatedEngine = new ClerkRAGEngine({ inMemory: true, seedDefault: false });
    assert.equal(isolatedEngine.getStatus().total_cases, 0);

    const steps: number[] = [];
    await testEngine.executeQuery({
      query: 'What is the standard for piercing the corporate veil in Delaware?',
      mode: 'FAST',
      extractiveOnly: true,
      onProgress: (step) => steps.push(step),
    });
    assert.deepEqual(steps, [1, 2, 3]);
  });

  it('returns VERIFIED with valid citations for a supported FAST query', async () => {
    const res = await testEngine.executeQuery({
      query: 'Is undercapitalization alone enough to pierce the corporate veil in Delaware?',
      mode: 'FAST',
    });

    assert.equal(res.status, 'VERIFIED');
    assert.equal(res.verified, true);
    assert.ok(res.citations.some((c) => c.case_name === 'Delaware_Veil_Piercing_Precedents'));
    assert.ok(res.verification_report.layer1_deterministic_citations.passed);
    assert.ok(res.verification_report.layer1b_body_length.word_count >= BODY_MIN_WORDS);
    assert.ok(res.verification_report.layer2_llm_groundedness.passed);
  });

  it('does not falsely reject common capitalized legal words like Court or Plaintiff', async () => {
    const res = await testEngine.executeQuery({
      query: 'Can a Court award liquidated damages under Section 74 without proving actual loss?',
      mode: 'FAST',
    });

    assert.equal(res.status, 'VERIFIED');
    assert.equal(res.verified, true);
  });

  it('fails closed with exact fallback for out-of-scope and absent-case queries', async () => {
    const oos = await testEngine.executeQuery({
      query: 'What did Loper Bright decide about Chevron deference?',
      mode: 'AUTO',
    });
    assert.equal(oos.status, 'INSUFFICIENT');
    assert.equal(oos.verified, false);
    assert.equal(oos.answer, FALLBACK_STRING);
    assert.equal(oos.citations.length, 0);

    const absentCase = await testEngine.executeQuery({
      query: 'What was the exact holding in Maula Bux v. Union of India under Section 74?',
      mode: 'FAST',
    });
    assert.equal(absentCase.status, 'INSUFFICIENT');
    assert.equal(absentCase.answer, FALLBACK_STRING);
  });

  it('synthesizes multiple isolated cases in DEEP THINKING mode', async () => {
    const res = await testEngine.executeQuery({
      query: 'Compare ONGC Saw Pipes and Kailash Nath on Section 74 compensation and loss.',
      mode: 'DEEP THINKING',
    });

    assert.equal(res.status, 'VERIFIED');
    assert.equal(res.executed_mode, 'DEEP THINKING');
    const cited = new Set(res.citations.map((c) => c.case_name));
    assert.ok(cited.has('ONGC_vs_Saw_Pipes_2003'));
    assert.ok(cited.has('Kailash_Nath_Associates_2015'));
  });

  it('ingests, replaces, and deletes custom documents in memory', async () => {
    const customEngine = new ClerkRAGEngine({ inMemory: true });
    const initialCount = customEngine.getStatus().total_cases;

    const ingested = await customEngine.ingestDocuments([
      {
        file_name: 'Custom_Contract_Precedent.pdf',
        pages: [
          {
            page_number: 1,
            text: 'Custom Contract Precedent holds that force majeure clauses excuse performance only when an unforeseeable supervening event renders performance objectively impossible.',
          },
        ],
      },
    ]);

    assert.equal(ingested.indexed_cases.length, 1);
    assert.equal(ingested.total_cases, initialCount + 1);

    customEngine.setPhraseMatchBoost(true);
    const queryRes = await customEngine.executeQuery({
      query: 'When do force majeure clauses excuse performance?',
      mode: 'FAST',
    });
    assert.equal(queryRes.status, 'VERIFIED');
    assert.ok(
      queryRes.citations.some((c) => c.case_name === 'Custom_Contract_Precedent')
    );

    const afterDelete = customEngine.deleteCase('Custom_Contract_Precedent');
    assert.equal(afterDelete.total_cases, initialCount);
  });

  it('supports instant extractiveOnly mode without calling Ollama', async () => {
    const res = await testEngine.executeQuery({
      query: 'What liquidated damages clause did the ONGC contract impose for delayed pipe delivery?',
      mode: 'FAST',
      extractiveOnly: true,
    });

    assert.equal(res.status, 'VERIFIED');
    assert.equal(res.verified, true);
    assert.ok(res.citations.some((c) => c.case_name === 'ONGC_vs_Saw_Pipes_2003'));
  });
});
