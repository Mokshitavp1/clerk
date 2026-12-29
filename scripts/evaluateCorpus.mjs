import { pathToFileURL } from 'node:url';
import { evaluateCaseResult, summarizeEvaluation } from './evaluationMetrics.mjs';

const baseUrl = (process.env.CLERK_BASE_URL || 'http://127.0.0.1:3000').replace(/\/$/, '');
const fallbackAnswer =
  'No verified answer could be found in the uploaded documents for this question.';
const extractiveOnly = process.argv.includes('--extractive');

const supportedCases = [
  {
    id: 'S01',
    query:
      'Under Section 74, can a court award stipulated damages without proving actual loss when quantification is impossible?',
    expectedSources: ['ONGC_vs_Saw_Pipes_2003'],
    expectedClaims: [{
      id: 'S01-C1',
      source: 'ONGC_vs_Saw_Pipes_2003',
      page: 14,
      evidence: ['impossible for the court to assess the compensation arising from breach'],
      answerTerms: [['genuine pre-estimate'], ['without proof of actual loss', 'without proving actual loss', 'not required to prove actual loss']],
    }],
  },
  {
    id: 'S02',
    query: 'When is proof of actual damage or loss still required for Section 74 compensation?',
    expectedSources: ['Kailash_Nath_Associates_2015'],
    expectedClaims: [{
      id: 'S02-C1',
      source: 'Kailash_Nath_Associates_2015',
      page: 7,
      evidence: ['where it is possible to prove actual damage or loss, such proof is not dispensed with'],
      answerTerms: [['actual damage or loss'], ['proof is not dispensed with', 'proof is still required', 'proof is required']],
    }],
  },
  {
    id: 'S03',
    query: 'How does Fateh Chand distinguish earnest money from later part-payments?',
    expectedSources: ['Fateh_Chand_vs_Balkishan_Das_1963'],
    expectedClaims: [{
      id: 'S03-C1',
      source: 'Fateh_Chand_vs_Balkishan_Das_1963',
      page: 1,
      evidence: [
        'forfeiture of Rs. 1,000 paid strictly as earnest money was unaffected by Section 74',
        'the subsequent Rs. 24,000 payment was manifestly a stipulation by way of penalty',
      ],
      answerTerms: [['rs 1 000'], ['rs 24 000'], ['earnest money'], ['part payment', 'payment toward price']],
    }],
  },
  {
    id: 'S04',
    query: 'What liquidated damages clause did the ONGC contract impose for delayed pipe delivery?',
    expectedSources: ['ONGC_vs_Saw_Pipes_2003'],
    expectedClaims: [{
      id: 'S04-C1',
      source: 'ONGC_vs_Saw_Pipes_2003',
      page: 1,
      evidence: ['liquidated damages at 1% of the contract price per week of delay up to a ceiling of 10%'],
      answerTerms: [['1%'], ['per week'], ['10%']],
    }],
  },
  {
    id: 'S05',
    query: 'What happened when the DDA re-auctioned the plot after forfeiting the deposit?',
    expectedSources: ['Kailash_Nath_Associates_2015'],
    expectedClaims: [{
      id: 'S05-C1',
      source: 'Kailash_Nath_Associates_2015',
      page: 1,
      evidence: ['DDA suffered zero actual loss and instead made a massive gain upon re-auction'],
      answerTerms: [['11 78 crores'], ['zero actual loss', 'no actual loss', 'no pecuniary loss', 'massive gain', 'windfall profit']],
    }],
  },
  {
    id: 'S06',
    query: 'What were the sale price and payments at issue in Fateh Chand v. Balkishan Das?',
    expectedSources: ['Fateh_Chand_vs_Balkishan_Das_1963'],
    expectedClaims: [{
      id: 'S06-C1',
      source: 'Fateh_Chand_vs_Balkishan_Das_1963',
      page: 1,
      evidence: ['property in Delhi for Rs. 1,12,500', 'Rs. 1,000 as earnest money and a further sum of Rs. 24,000'],
      answerTerms: [['1 12 500'], ['1 000'], ['24 000']],
    }],
  },
  {
    id: 'S07',
    query: 'What two-prong test applies to piercing the corporate veil under Delaware law?',
    expectedSources: ['Delaware_Veil_Piercing_Precedents'],
    expectedClaims: [{
      id: 'S07-C1',
      source: 'Delaware_Veil_Piercing_Precedents',
      page: 1,
      evidence: ['single economic entity', 'overall element of injustice, fraud, or unfairness'],
      answerTerms: [['single economic entity'], ['injustice', 'fraud', 'unfairness']],
    }],
  },
  {
    id: 'S08',
    query: 'Is undercapitalization alone enough to pierce the corporate veil in Delaware?',
    expectedSources: ['Delaware_Veil_Piercing_Precedents'],
    expectedClaims: [{
      id: 'S08-C1',
      source: 'Delaware_Veil_Piercing_Precedents',
      page: 4,
      evidence: ['undercapitalization alone is insufficient to pierce the corporate veil'],
      answerTerms: [['undercapitalization alone is insufficient', 'undercapitalization alone is not enough', 'undercapitalization alone cannot'], ['fraud', 'sham', 'injustice']],
    }],
  },
  {
    id: 'S09',
    query: 'What is the general New York medical malpractice limitation period under CPLR 214-a?',
    expectedSources: ['NY_CPLR_214a_Medical_Malpractice'],
    expectedClaims: [{
      id: 'S09-C1',
      source: 'NY_CPLR_214a_Medical_Malpractice',
      page: 1,
      evidence: ['within two years and six months (30 months)'],
      answerTerms: [['two years and six months', '2.5 years', '30 months']],
    }],
  },
  {
    id: 'S10',
    query: 'What exception applies when a foreign object is left inside a patient during surgery?',
    expectedSources: ['NY_CPLR_214a_Medical_Malpractice'],
    expectedClaims: [{
      id: 'S10-C1',
      source: 'NY_CPLR_214a_Medical_Malpractice',
      page: 3,
      evidence: ['the action may be commenced within one year of the date of such discovery'],
      answerTerms: [['foreign object'], ['one year'], ['discovery']],
    }],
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
    body: JSON.stringify({
      query: testCase.query,
      mode: testCase.mode || 'FAST',
      extractiveOnly,
    }),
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
  const expectedReferenceCases = [
    ...new Set([...supportedCases, ...trickyCases].flatMap((testCase) => testCase.expectedSources || [])),
  ];
  const indexedCaseNames = new Set((status.cases || []).map((item) => item.case_name));
  const missingReferenceCases = expectedReferenceCases.filter(
    (caseName) => !indexedCaseNames.has(caseName)
  );
  console.log(
    JSON.stringify({
      base_url: baseUrl,
      indexed_cases: status.total_cases,
      indexed_chunks: status.total_chunks,
      expected_reference_cases_missing: missingReferenceCases,
      ollama_connected: Boolean(status.ollama?.connected),
      evaluation_mode: extractiveOnly ? 'extractive-only' : 'configured-generation',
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
      const category = testCase.category || kind;
      const row = evaluateCaseResult(testCase, result, category, fallbackAnswer);
      results.push(row);
      console.log(JSON.stringify(row));
    }
  }

  const summary = summarizeEvaluation(results);
  console.log(JSON.stringify({ summary }));
  if (summary.failed_ids.length > 0) {
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
