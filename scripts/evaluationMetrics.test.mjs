import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { evaluateCaseResult, summarizeEvaluation } from './evaluationMetrics.mjs';

const fallbackAnswer =
  'No verified answer could be found in the uploaded documents for this question.';

const supportedCase = {
  id: 'S-test',
  expectedSources: ['Case_A'],
  expectedClaims: [
    {
      id: 'C-test',
      source: 'Case_A',
      page: 2,
      evidence: ['loss is difficult or impossible to prove'],
      answerTerms: [['without proof of actual loss', 'without proving actual loss']],
    },
  ],
};

const supportedResult = {
  status: 'VERIFIED',
  answer: 'The claim is supported.',
  body_markdown: 'A genuine estimate may be awarded without proof of actual loss.',
  citations: [{ case_name: 'Case_A', page_number: 2, valid_in_context: true }],
  stage1_shortlist: [{ case_name: 'Case_A' }],
  stage2_chunks: [
    {
      case_name: 'Case_A',
      page_number: 2,
      selected_for_context: true,
      text: 'A genuine estimate may be used where loss is difficult or impossible to prove.',
    },
  ],
  latency_ms: 25,
};

describe('evaluation metrics', () => {
  it('requires expected claims to appear in the answer and in cited retrieved evidence', () => {
    const passing = evaluateCaseResult(supportedCase, supportedResult, 'supported', fallbackAnswer);
    assert.equal(passing.expected_claims[0].passed, true);
    assert.equal(passing.retrieval_recall_at_3, 1);

    const missingEvidence = {
      ...supportedResult,
      stage2_chunks: [
        { ...supportedResult.stage2_chunks[0], text: 'A different legal proposition.' },
      ],
    };
    const failed = evaluateCaseResult(
      supportedCase,
      missingEvidence,
      'supported',
      fallbackAnswer
    );
    assert.equal(failed.expected_claims[0].answer_matches, true);
    assert.equal(failed.expected_claims[0].cited_evidence_matches, false);
    assert.equal(failed.passed, false);
  });

  it('requires exact fail-closed refusals with no citations', () => {
    const testCase = { id: 'O-test' };
    const refusal = evaluateCaseResult(
      testCase,
      { status: 'INSUFFICIENT', answer: fallbackAnswer, citations: [] },
      'out_of_scope',
      fallbackAnswer
    );
    assert.equal(refusal.passed, true);

    const fabricated = evaluateCaseResult(
      testCase,
      {
        status: 'INSUFFICIENT',
        answer: 'Here is an unsupported answer.',
        citations: [{ case_name: 'Case_A' }],
      },
      'out_of_scope',
      fallbackAnswer
    );
    assert.equal(fabricated.refusal_check, false);
    assert.equal(fabricated.passed, false);
  });

  it('does not count invalid citation pairs as expected source coverage', () => {
    const invalidCitation = {
      ...supportedResult,
      citations: [{ case_name: 'Case_A', page_number: 2, valid_in_context: false }],
    };
    const row = evaluateCaseResult(
      supportedCase,
      invalidCitation,
      'supported',
      fallbackAnswer
    );

    assert.equal(row.source_check, false);
    assert.equal(row.expected_claims[0].cited_evidence_matches, false);
    assert.equal(row.passed, false);
  });

  it('summarizes claim, source, retrieval, and latency metrics', () => {
    const row = evaluateCaseResult(
      supportedCase,
      supportedResult,
      'supported',
      fallbackAnswer
    );
    const summary = summarizeEvaluation([row]);

    assert.equal(summary.cases_passed, 1);
    assert.equal(summary.expected_claims_supported, 1);
    assert.equal(summary.mean_expected_source_recall, 1);
    assert.equal(summary.mean_retrieval_recall_at_3, 1);
    assert.deepEqual(summary.latency_ms, { median: 25, p95: 25 });
  });
});
