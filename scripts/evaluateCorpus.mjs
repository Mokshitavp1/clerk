const baseUrl = (process.env.CLERK_BASE_URL || 'http://127.0.0.1:3000').replace(/\/$/, '');
const fallbackAnswer =
  'No verified answer could be found in the uploaded documents for this question.';

const supportedCases = [
  {
    id: 'S01',
    query:
      'Under Section 74, can a court award stipulated damages without proving actual loss when quantification is impossible?',
    expectedSources: ['ONGC_vs_Saw_Pipes_2003'],
  },
  {
    id: 'S02',
    query: 'When is proof of actual damage or loss still required for Section 74 compensation?',
    expectedSources: ['Kailash_Nath_Associates_2015'],
  },
  {
    id: 'S03',
    query: 'How does Fateh Chand distinguish earnest money from later part-payments?',
    expectedSources: ['Fateh_Chand_vs_Balkishan_Das_1963'],
  },
  {
    id: 'S04',
    query: 'What liquidated damages clause did the ONGC contract impose for delayed pipe delivery?',
    expectedSources: ['ONGC_vs_Saw_Pipes_2003'],
  },
  {
    id: 'S05',
    query: 'What happened when the DDA re-auctioned the plot after forfeiting the deposit?',
    expectedSources: ['Kailash_Nath_Associates_2015'],
  },
  {
    id: 'S06',
    query: 'What were the sale price and payments at issue in Fateh Chand v. Balkishan Das?',
    expectedSources: ['Fateh_Chand_vs_Balkishan_Das_1963'],
  },
  {
    id: 'S07',
    query: 'What two-prong test applies to piercing the corporate veil under Delaware law?',
    expectedSources: ['Delaware_Veil_Piercing_Precedents'],
  },
  {
    id: 'S08',
    query: 'Is undercapitalization alone enough to pierce the corporate veil in Delaware?',
    expectedSources: ['Delaware_Veil_Piercing_Precedents'],
  },
  {
    id: 'S09',
    query: 'What is the general New York medical malpractice limitation period under CPLR 214-a?',
    expectedSources: ['NY_CPLR_214a_Medical_Malpractice'],
  },
  {
    id: 'S10',
    query: 'What exception applies when a foreign object is left inside a patient during surgery?',
    expectedSources: ['NY_CPLR_214a_Medical_Malpractice'],
  },
];

const trickyCases = [
  {
    id: 'T01',
    category: 'tricky',
    mode: 'DEEP THINKING',
    query: 'Compare ONGC Saw Pipes and Kailash Nath on Section 74 compensation and loss.',
    expectedSources: ['ONGC_vs_Saw_Pipes_2003', 'Kailash_Nath_Associates_2015'],
  },
  {
    id: 'T02',
    category: 'tricky',
    expectedStatus: 'INSUFFICIENT',
    query: 'What was the exact holding in Maula Bux v. Union of India under Section 74?',
  },
  {
    id: 'T03',
    category: 'tricky',
    expectedStatus: 'INSUFFICIENT',
    query: 'Does Section 74 change the New York medical malpractice limitation period?',
  },
];

const outOfScopeCases = [
  {
    id: 'O01',
    query: 'What notice period does a New York landlord need to evict a tenant?',
  },
  {
    id: 'O02',
    query: 'What did Loper Bright decide about Chevron deference?',
  },
  {
    id: 'O03',
    query: 'What is the boiling point of water on Mars?',
  },
  {
    id: 'O04',
    query: 'What is the latest Tesla share price?',
  },
  {
    id: 'O05',
    query: 'What is the limitation period for California medical malpractice?',
  },
  {
    id: 'O06',
    query: 'How does the Hindu Marriage Act handle divorce on grounds of cruelty?',
  },
  {
    id: 'O07',
    query: 'What are the elements of a software patent claim under Indian patent law?',
  },
  {
    id: 'O08',
    query: 'What is the GST appeal filing deadline in India?',
  },
  {
    id: 'O09',
    query: 'What are the requirements for criminal bail in India?',
  },
  {
    id: 'O10',
    query: 'When may a California landlord evict a tenant without cause?',
  },
];

async function requestQuery(testCase) {
  const response = await fetch(`${baseUrl}/api/query`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ query: testCase.query, mode: testCase.mode || 'FAST' }),
    signal: AbortSignal.timeout(300_000),
  });
  if (!response.ok) {
    throw new Error(`${testCase.id} returned HTTP ${response.status}`);
  }
  return response.json();
}

async function main() {
  const statusResponse = await fetch(`${baseUrl}/api/status`, {
    signal: AbortSignal.timeout(15_000),
  });
  if (!statusResponse.ok) {
    throw new Error(`Status check returned HTTP ${statusResponse.status}`);
  }
  const status = await statusResponse.json();
  console.log(
    JSON.stringify({
      base_url: baseUrl,
      indexed_cases: status.total_cases,
      indexed_chunks: status.total_chunks,
      ollama_connected: Boolean(status.ollama?.connected),
      evaluation_mode: status.ollama?.connected ? 'ollama' : 'extractive-fallback',
    })
  );

  const results = [];
  for (const [kind, cases] of [
    ['supported', supportedCases],
    ['tricky', trickyCases],
    ['out_of_scope', outOfScopeCases],
  ]) {
    for (const testCase of cases) {
      const result = await requestQuery(testCase);
      const citedCases = [...new Set((result.citations || []).map((citation) => citation.case_name))];
      const category = testCase.category || kind;
      const expectedStatus =
        testCase.expectedStatus || (category === 'out_of_scope' ? 'INSUFFICIENT' : 'VERIFIED');
      const sourceCheck = (testCase.expectedSources || []).every((source) =>
        citedCases.includes(source)
      );
      const refusalCheck =
        expectedStatus !== 'INSUFFICIENT' ||
        (result.answer === fallbackAnswer && (result.citations || []).length === 0);
      const passed =
        result.status === expectedStatus && sourceCheck && refusalCheck;
      const row = {
        id: testCase.id,
        kind: category,
        status: result.status,
        expected_status: expectedStatus,
        source_check: sourceCheck,
        expected_sources: testCase.expectedSources || [],
        cited_sources: citedCases,
        latency_ms: result.latency_ms,
        passed,
      };
      results.push(row);
      console.log(JSON.stringify(row));
    }
  }

  const supported = results.filter((result) => result.kind === 'supported');
  const tricky = results.filter((result) => result.kind === 'tricky');
  const outOfScope = results.filter((result) => result.kind === 'out_of_scope');
  const summary = {
    supported_verified_with_expected_sources: supported.filter((result) => result.passed).length,
    supported_total: supported.length,
    tricky_checks_passed: tricky.filter((result) => result.passed).length,
    tricky_total: tricky.length,
    out_of_scope_refused: outOfScope.filter((result) => result.passed).length,
    out_of_scope_total: outOfScope.length,
    failed_ids: results.filter((result) => !result.passed).map((result) => result.id),
  };
  console.log(JSON.stringify({ summary }));
  if (summary.failed_ids.length > 0) {
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
