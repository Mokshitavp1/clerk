const normalizeText = (value) =>
  String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9§]+/g, ' ')
    .trim()
    .replace(/\s+/g, ' ');

function answerMatchesTerms(answer, termGroups = []) {
  const normalizedAnswer = normalizeText(answer);
  return termGroups.every((group) =>
    group.some((term) => normalizedAnswer.includes(normalizeText(term)))
  );
}

function evaluateExpectedClaim(claim, result) {
  const citation = (result.citations || []).find(
    (item) =>
      item.case_name === claim.source &&
      item.page_number === claim.page &&
      item.valid_in_context !== false
  );
  const citedPassage = (result.stage2_chunks || []).find(
    (chunk) =>
      chunk.case_name === claim.source &&
      chunk.page_number === claim.page &&
      chunk.selected_for_context &&
      (claim.evidence || []).every((snippet) =>
        normalizeText(chunk.text).includes(normalizeText(snippet))
      )
  );
  const answerMatches = answerMatchesTerms(result.body_markdown, claim.answerTerms);

  return {
    id: claim.id,
    source: claim.source,
    page: claim.page,
    answer_matches: answerMatches,
    cited_evidence_matches: Boolean(citation && citedPassage),
    passed: answerMatches && Boolean(citation && citedPassage),
  };
}

export function evaluateCaseResult(testCase, result, category, fallbackAnswer) {
  const expectedStatus =
    testCase.expectedStatus || (category === 'out_of_scope' ? 'INSUFFICIENT' : 'VERIFIED');
  const citations = result.citations || [];
  const validCitations = citations.filter((citation) => citation.valid_in_context !== false);
  const citedCases = [...new Set(validCitations.map((citation) => citation.case_name))];
  const expectedSources = testCase.expectedSources || [];
  const expectedSourceSet = new Set(expectedSources);
  const expectedSourceHits = expectedSources.filter((source) => citedCases.includes(source)).length;
  const sourceRecall = expectedSources.length
    ? expectedSourceHits / expectedSources.length
    : null;
  const sourceCheck = expectedSourceHits === expectedSources.length;
  const refusalCheck =
    expectedStatus !== 'INSUFFICIENT' ||
    (result.answer === fallbackAnswer && citations.length === 0);
  const claimResults = (testCase.expectedClaims || []).map((claim) =>
    evaluateExpectedClaim(claim, result)
  );
  const claimCheck = claimResults.every((claim) => claim.passed);
  const topThreeCases = new Set(
    (result.stage1_shortlist || []).slice(0, 3).map((candidate) => candidate.case_name)
  );
  const retrievalRecallAt3 = expectedSources.length
    ? expectedSources.filter((source) => topThreeCases.has(source)).length / expectedSources.length
    : null;
  const unexpectedCitations = citedCases.filter((source) => !expectedSourceSet.has(source));
  const passed =
    result.status === expectedStatus && sourceCheck && refusalCheck && claimCheck;

  return {
    id: testCase.id,
    kind: category,
    status: result.status,
    expected_status: expectedStatus,
    source_check: sourceCheck,
    expected_sources: expectedSources,
    cited_sources: citedCases,
    source_recall: sourceRecall,
    retrieval_recall_at_3: retrievalRecallAt3,
    unexpected_citations: unexpectedCitations,
    expected_claims: claimResults,
    refusal_check: refusalCheck,
    latency_ms: result.latency_ms,
    passed,
  };
}

function percentile(values, fraction) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(fraction * sorted.length) - 1)];
}

export function summarizeEvaluation(results) {
  const byKind = (kind) => results.filter((result) => result.kind === kind);
  const claimResults = results.flatMap((result) => result.expected_claims);
  const sourceRecalls = results
    .map((result) => result.source_recall)
    .filter((value) => value !== null);
  const retrievalRecalls = results
    .map((result) => result.retrieval_recall_at_3)
    .filter((value) => value !== null);
  const latencies = results
    .map((result) => result.latency_ms)
    .filter((value) => Number.isFinite(value));
  const countPassed = (rows) => rows.filter((result) => result.passed).length;
  const mean = (values) =>
    values.length ? Number((values.reduce((sum, value) => sum + value, 0) / values.length).toFixed(3)) : null;

  const supported = byKind('supported');
  const tricky = byKind('tricky');
  const outOfScope = byKind('out_of_scope');

  return {
    cases_passed: countPassed(results),
    cases_total: results.length,
    supported_passed: countPassed(supported),
    supported_total: supported.length,
    tricky_passed: countPassed(tricky),
    tricky_total: tricky.length,
    out_of_scope_refused: countPassed(outOfScope),
    out_of_scope_total: outOfScope.length,
    expected_claims_supported: countPassed(claimResults),
    expected_claims_total: claimResults.length,
    mean_expected_source_recall: mean(sourceRecalls),
    mean_retrieval_recall_at_3: mean(retrievalRecalls),
    latency_ms: {
      median: percentile(latencies, 0.5),
      p95: percentile(latencies, 0.95),
    },
    failed_ids: results.filter((result) => !result.passed).map((result) => result.id),
  };
}
