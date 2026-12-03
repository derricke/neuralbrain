import type { CreateNoteInput } from '../../memory/noteStore';
import type { ObservationKind } from '../../memory/observationStore';

export const REGRESSION_PROJECT_ID = 'nb-regression-suite';

export type CorpusDomain = 'coding' | 'personal';

export interface RegressionObservationFixture {
  id: string;
  domain: CorpusDomain;
  kind: ObservationKind;
  session_id: string;
  event_at: string;
  tool_name?: string;
  file_path?: string;
  failed?: boolean;
  input?: string;
  output?: string;
}

export interface RegressionNoteFixture {
  id: string;
  domain: CorpusDomain;
  type: CreateNoteInput['type'];
  title: string;
  content: string;
  event_at: string;
  concepts?: string[];
  files?: string[];
}

export type RegressionQueryCategory =
  | 'code_symbol'
  | 'stopword_heavy'
  | 'temporal'
  | 'preference_update'
  | 'multi_fact_entity'
  | 'unanswerable';

export interface RegressionQueryFixture {
  id: string;
  domain: CorpusDomain;
  category: RegressionQueryCategory;
  q: string;
  /** Expected relevant record IDs. Empty array indicates an unanswerable query. */
  relevantIds: string[];
  reference_date?: string;
  after?: string;
  before?: string;
  temporal_bias?: 'none' | 'recent' | 'upcoming';
}

/**
 * Hand-written, balanced retrieval regression corpus (47 coding + 47 personal = 94 records).
 * Never copy benchmark questions from LongMemEval or LoCoMo, and never tune production
 * search code specifically to these fixtures.
 */
export const REGRESSION_OBSERVATIONS: RegressionObservationFixture[] = [
  // ============================================================================
  // CODING TARGETS (13 observations)
  // ============================================================================
  {
    id: 'obs-code-pool-busy',
    domain: 'coding',
    kind: 'tool_call',
    session_id: 'sess-code-pool',
    event_at: '2025-04-14T16:20:00Z',
    tool_name: 'run_tests',
    file_path: 'src/db/poolManager.ts',
    failed: true,
    input: 'npm test -- src/db/poolManager.test.ts',
    output:
      'Error: SQLITE_BUSY_SNAPSHOT during concurrent checkpoint in src/db/poolManager.ts. Fixed by adding capped exponential jitter backoff (50ms..800ms, 5 attempts) around write transactions.',
  },
  {
    id: 'obs-code-jwt-grace',
    domain: 'coding',
    kind: 'tool_call',
    session_id: 'sess-code-auth',
    event_at: '2025-03-19T11:10:00Z',
    tool_name: 'edit_file',
    file_path: 'src/auth/tokenRotation.ts',
    input: 'Add 15-second grace window for ERR_JWT_EXPIRED_GRACE in src/auth/tokenRotation.ts',
    output:
      'Updated verifyRefreshToken() to return ERR_JWT_EXPIRED_GRACE when a rotated token is reused within the 15s grace window instead of immediately revoking the family.',
  },
  {
    id: 'obs-code-elena-review',
    domain: 'coding',
    kind: 'prompt',
    session_id: 'sess-code-auth',
    event_at: '2025-03-20T09:30:00Z',
    input:
      'Elena Novak reviewed src/auth/tokenRotation.ts this morning and flagged a refresh-token race condition when two browser tabs fire concurrent /auth/refresh requests.',
  },
  {
    id: 'obs-code-elena-followup',
    domain: 'coding',
    kind: 'prompt',
    session_id: 'sess-code-auth',
    event_at: '2025-03-20T10:15:00Z',
    input:
      'Elena Novak also asked us to add per-IP rate limiting of 10 requests per minute on /auth/refresh inside src/auth/tokenRotation.ts.',
  },
  {
    id: 'obs-code-dataview-err',
    domain: 'coding',
    kind: 'tool_call',
    session_id: 'sess-code-binary',
    event_at: '2025-02-11T14:05:00Z',
    tool_name: 'run_tests',
    file_path: 'src/binary/frameParser.ts',
    failed: true,
    input: 'node --test src/binary/frameParser.test.ts',
    output:
      'RangeError: Offset is outside the bounds of the DataView at decodeHeader (src/binary/frameParser.ts:84). Cause: truncated WebSocket frame shorter than 12-byte header lacked a byteLength guard.',
  },
  {
    id: 'obs-code-migration-lock',
    domain: 'coding',
    kind: 'prompt',
    session_id: 'sess-code-migrations',
    event_at: '2025-03-04T18:40:00Z',
    input:
      'We finally fixed the lock timeout in src/cli/migrationRunner.ts by setting lock_timeout = 4s and running CREATE INDEX CONCURRENTLY outside the main transaction block.',
  },
  {
    id: 'obs-code-pref-biome',
    domain: 'coding',
    kind: 'prompt',
    session_id: 'sess-code-prefs',
    event_at: '2025-01-25T13:00:00Z',
    input:
      'I prefer Biome over Prettier for TypeScript formatting with single quotes and no semicolons, and I always use zod schemas at API boundaries instead of hand-rolled validators.',
  },
  {
    id: 'obs-code-old-queue',
    domain: 'coding',
    kind: 'prompt',
    session_id: 'sess-code-queue-v1',
    event_at: '2025-01-10T10:00:00Z',
    input: 'Initially we set up BullMQ on Redis to process nightly billing and report jobs.',
  },
  {
    id: 'obs-code-update-queue',
    domain: 'coding',
    kind: 'prompt',
    session_id: 'sess-code-queue-v2',
    event_at: '2025-04-02T10:00:00Z',
    input:
      'We migrated the background job queue from BullMQ on Redis to Graphile Worker on Postgres so transactional job enqueueing lives in the same database.',
  },
  {
    id: 'obs-code-ci-ubuntu',
    domain: 'coding',
    kind: 'prompt',
    session_id: 'sess-code-ci',
    event_at: '2025-04-10T08:45:00Z',
    input:
      'Switched all GitHub Actions CI runners from ubuntu-22.04 to ubuntu-24.04 to pick up Node 24 native SQLite support.',
  },
  {
    id: 'obs-code-csp-nonce',
    domain: 'coding',
    kind: 'prompt',
    session_id: 'sess-code-security',
    event_at: '2025-03-11T15:20:00Z',
    input:
      'Yesterday we rolled out per-request CSP nonces in src/middleware/securityHeaders.ts to eliminate unsafe-inline script directives.',
  },
  {
    id: 'obs-code-sentry-sourcemap',
    domain: 'coding',
    kind: 'tool_call',
    session_id: 'sess-code-release',
    event_at: '2025-04-21T11:30:00Z',
    tool_name: 'run_command',
    file_path: 'scripts/uploadSourcemaps.ts',
    input: 'npx ts-node scripts/uploadSourcemaps.ts --release=v2.14.0',
    output: 'Uploaded 42 sourcemap artifacts tagged with SENTRY_RELEASE commit SHA.',
  },
  {
    id: 'obs-code-redis-failover',
    domain: 'coding',
    kind: 'prompt',
    session_id: 'sess-code-pool',
    event_at: '2025-04-14T17:15:00Z',
    input:
      'During the Redis Sentinel failover in us-west-2, spike traffic hit src/db/poolManager.ts and caused SQLITE_BUSY_SNAPSHOT errors until we enabled jittered retry backoff.',
  },

  // ============================================================================
  // CODING DISTRACTORS (22 observations — verbose responses, routine tools, generic prompts)
  // ============================================================================
  {
    id: 'obs-code-dist-01',
    domain: 'coding',
    kind: 'response',
    session_id: 'sess-code-dist-1',
    event_at: '2025-01-14T09:00:00Z',
    output:
      'When you are thinking about how to set up your database connection pool and what kind of configuration you should use for the project, there are many things to consider. First, you should check what the default timeout is. Second, you should think about how many connections your database can handle at the same time. Third, you should monitor errors in the logs and make sure that you have good observability.',
  },
  {
    id: 'obs-code-dist-02',
    domain: 'coding',
    kind: 'response',
    session_id: 'sess-code-dist-1',
    event_at: '2025-01-16T10:30:00Z',
    output:
      'Here is a general overview of how authentication tokens work in web applications. Typically a server issues an access token and a refresh token. When the access token expires, the client sends a request to obtain a new one. You should always store secrets securely, use HTTPS everywhere, and rotate keys periodically according to your security policy.',
  },
  {
    id: 'obs-code-dist-03',
    domain: 'coding',
    kind: 'response',
    session_id: 'sess-code-dist-2',
    event_at: '2025-01-20T14:15:00Z',
    output:
      'Formatting and linting tools help teams keep their codebase consistent. Many developers compare ESLint, Prettier, StandardJS, and other formatters when starting a new repository. It is also important to validate user input at the edges of your application so malformed payloads do not reach your business logic.',
  },
  {
    id: 'obs-code-dist-04',
    domain: 'coding',
    kind: 'response',
    session_id: 'sess-code-dist-2',
    event_at: '2025-01-28T11:00:00Z',
    output:
      'Password hashing is an essential part of web security. Older systems used MD5 or SHA-1, which are no longer safe. Modern systems choose memory-hard or slow key derivation functions with per-user random salts so offline cracking is expensive.',
  },
  {
    id: 'obs-code-dist-05',
    domain: 'coding',
    kind: 'response',
    session_id: 'sess-code-dist-3',
    event_at: '2025-02-02T16:40:00Z',
    output:
      'Background job queues allow web servers to offload slow work like sending emails, generating PDFs, or processing webhooks. Popular options include message brokers, in-memory queues, and relational database queues. Choosing the right queue depends on throughput, retry semantics, and operational simplicity.',
  },
  {
    id: 'obs-code-dist-06',
    domain: 'coding',
    kind: 'tool_call',
    session_id: 'sess-code-dist-3',
    event_at: '2025-02-04T12:20:00Z',
    tool_name: 'read_file',
    file_path: 'src/ui/tableSort.ts',
    input: 'Read src/ui/tableSort.ts lines 1-120',
    output: 'export function sortTableRows(rows, column, direction) { return [...rows].sort(...); }',
  },
  {
    id: 'obs-code-dist-07',
    domain: 'coding',
    kind: 'tool_call',
    session_id: 'sess-code-dist-4',
    event_at: '2025-02-09T09:50:00Z',
    tool_name: 'run_command',
    file_path: 'package.json',
    input: 'npm run lint',
    output: 'Checked 84 files in 312ms. No lint errors found.',
  },
  {
    id: 'obs-code-dist-08',
    domain: 'coding',
    kind: 'prompt',
    session_id: 'sess-code-dist-4',
    event_at: '2025-02-14T15:10:00Z',
    input: 'Can you check why the CSV export button in src/ui/exportDialog.ts wraps long headers?',
  },
  {
    id: 'obs-code-dist-09',
    domain: 'coding',
    kind: 'tool_call',
    session_id: 'sess-code-dist-5',
    event_at: '2025-02-18T17:00:00Z',
    tool_name: 'edit_file',
    file_path: 'src/metrics/prometheusExporter.ts',
    input: 'Add http_request_duration_seconds histogram buckets',
    output: 'Updated src/metrics/prometheusExporter.ts with 50ms, 100ms, 250ms, 500ms, 1000ms buckets.',
  },
  {
    id: 'obs-code-dist-10',
    domain: 'coding',
    kind: 'response',
    session_id: 'sess-code-dist-5',
    event_at: '2025-02-25T13:30:00Z',
    output:
      'When running database schema migrations in production, you should always back up the database first, test the migration on a staging snapshot, and watch for long-running table locks that could block incoming web requests.',
  },
  {
    id: 'obs-code-dist-11',
    domain: 'coding',
    kind: 'tool_call',
    session_id: 'sess-code-dist-6',
    event_at: '2025-03-01T10:15:00Z',
    tool_name: 'run_command',
    file_path: 'Dockerfile',
    input: 'docker build -t app-local:dev .',
    output: 'Successfully built image app-local:dev in 18.4s using cached node:24-slim base layer.',
  },
  {
    id: 'obs-code-dist-12',
    domain: 'coding',
    kind: 'prompt',
    session_id: 'sess-code-dist-6',
    event_at: '2025-03-06T11:45:00Z',
    input: 'Please rename the dark-mode CSS variable in src/styles/theme.css from --bg-0 to --surface-base.',
  },
  {
    id: 'obs-code-dist-13',
    domain: 'coding',
    kind: 'tool_call',
    session_id: 'sess-code-dist-7',
    event_at: '2025-03-10T16:00:00Z',
    tool_name: 'edit_file',
    file_path: 'src/email/smtpRelay.ts',
    input: 'Set TLS minVersion to TLSv1.3 in src/email/smtpRelay.ts',
    output: 'Updated SMTP transport tls options to enforce TLSv1.3.',
  },
  {
    id: 'obs-code-dist-14',
    domain: 'coding',
    kind: 'response',
    session_id: 'sess-code-dist-7',
    event_at: '2025-03-15T14:20:00Z',
    output:
      'Webhooks can fail for many reasons including network timeouts, DNS glitches, or temporary 503 responses from the receiver. A reliable delivery system usually records delivery attempts, retries with backoff, and deduplicates events on the receiving side.',
  },
  {
    id: 'obs-code-dist-15',
    domain: 'coding',
    kind: 'prompt',
    session_id: 'sess-code-dist-8',
    event_at: '2025-03-23T09:15:00Z',
    input: 'Let us bump the TypeScript compiler target to ES2023 in tsconfig.json after the sprint.',
  },
  {
    id: 'obs-code-dist-16',
    domain: 'coding',
    kind: 'tool_call',
    session_id: 'sess-code-dist-8',
    event_at: '2025-03-30T12:00:00Z',
    tool_name: 'run_tests',
    file_path: 'src/ui/datePicker.test.ts',
    input: 'npm test -- src/ui/datePicker.test.ts',
    output: 'PASS src/ui/datePicker.test.ts (14 tests passed in 0.9s).',
  },
  {
    id: 'obs-code-dist-17',
    domain: 'coding',
    kind: 'response',
    session_id: 'sess-code-dist-9',
    event_at: '2025-04-04T15:50:00Z',
    output:
      'In distributed systems, failovers happen when a primary node becomes unreachable and a replica is promoted. Clients should reconnect cleanly, re-authenticate if needed, and avoid thundering herds when traffic resumes.',
  },
  {
    id: 'obs-code-dist-18',
    domain: 'coding',
    kind: 'prompt',
    session_id: 'sess-code-dist-9',
    event_at: '2025-04-12T13:10:00Z',
    input: 'Can we trim the README badges and move the architecture diagram into docs/OVERVIEW.md?',
  },
  {
    id: 'obs-code-dist-19',
    domain: 'coding',
    kind: 'tool_call',
    session_id: 'sess-code-dist-10',
    event_at: '2025-04-18T10:05:00Z',
    tool_name: 'edit_file',
    file_path: 'src/routes/health.ts',
    input: 'Add uptime_seconds field to GET /health response',
    output: 'Added process.uptime() rounded to integer seconds in src/routes/health.ts.',
  },
  {
    id: 'obs-code-dist-20',
    domain: 'coding',
    kind: 'prompt',
    session_id: 'sess-code-dist-10',
    event_at: '2025-04-25T17:30:00Z',
    input: 'Remember to archive old staging S3 logs older than 30 days using a lifecycle rule.',
  },
  {
    id: 'obs-code-dist-21',
    domain: 'coding',
    kind: 'prompt',
    session_id: 'sess-code-dist-11',
    event_at: '2025-04-22T09:40:00Z',
    input: 'Can we add a Makefile target that runs typecheck and unit tests in parallel?',
  },
  {
    id: 'obs-code-dist-22',
    domain: 'coding',
    kind: 'tool_call',
    session_id: 'sess-code-dist-11',
    event_at: '2025-04-27T14:25:00Z',
    tool_name: 'read_file',
    file_path: 'src/lib/formatBytes.ts',
    input: 'Read src/lib/formatBytes.ts',
    output: 'export function formatBytes(bytes: number) { return `${bytes} B`; }',
  },

  // ============================================================================
  // PERSONAL TARGETS (15 observations)
  // ============================================================================
  {
    id: 'obs-pers-coffee-pref',
    domain: 'personal',
    kind: 'prompt',
    session_id: 'sess-pers-coffee',
    event_at: '2025-01-22T08:15:00Z',
    input:
      'I prefer pour-over Ethiopian Yirgacheffe light roast coffee beans in the morning and I avoid oily dark French roast.',
  },
  {
    id: 'obs-pers-pottery-old',
    domain: 'personal',
    kind: 'prompt',
    session_id: 'sess-pers-pottery-1',
    event_at: '2025-01-12T17:00:00Z',
    input: 'Signed up for a monthly pottery studio membership at Clayworks Downtown.',
  },
  {
    id: 'obs-pers-pottery-update',
    domain: 'personal',
    kind: 'prompt',
    session_id: 'sess-pers-pottery-2',
    event_at: '2025-03-29T18:20:00Z',
    input:
      'I moved my pottery studio membership from Clayworks Downtown to Kiln Collective in Northside because they have larger electric kilns.',
  },
  {
    id: 'obs-pers-half-marathon',
    domain: 'personal',
    kind: 'prompt',
    session_id: 'sess-pers-running',
    event_at: '2025-04-13T11:30:00Z',
    input:
      'Finished the Bayfront Half-Marathon in 1 hour 48 minutes with negative splits along the harbor.',
  },
  {
    id: 'obs-pers-sourdough-workshop',
    domain: 'personal',
    kind: 'prompt',
    session_id: 'sess-pers-baking',
    event_at: '2025-04-14T19:00:00Z',
    input:
      'Attended the weekend sourdough fermentation workshop at Hearthstone Bakery and brought home a mature rye starter.',
  },
  {
    id: 'obs-pers-dentist-march',
    domain: 'personal',
    kind: 'prompt',
    session_id: 'sess-pers-health',
    event_at: '2025-03-14T14:00:00Z',
    input:
      'Had my routine dental cleaning appointment with Dr. Ananya Patel at Bayside Dental; zero cavities and booked the next checkup for September.',
  },
  {
    id: 'obs-pers-flight-seat-pref',
    domain: 'personal',
    kind: 'prompt',
    session_id: 'sess-pers-travel',
    event_at: '2025-02-03T20:10:00Z',
    input:
      'I always prefer window seats on overnight flights so I can lean against the wall, and I never book middle seats.',
  },
  {
    id: 'obs-pers-isp-old',
    domain: 'personal',
    kind: 'prompt',
    session_id: 'sess-pers-home-1',
    event_at: '2025-01-05T12:00:00Z',
    input: 'My home internet is currently Comcast Xfinity cable at 300 Mbps.',
  },
  {
    id: 'obs-pers-isp-update',
    domain: 'personal',
    kind: 'prompt',
    session_id: 'sess-pers-home-2',
    event_at: '2025-04-06T16:30:00Z',
    input:
      'I switched my home internet provider from Comcast Xfinity to Sonic Fiber 10Gbps and finally returned the rental modem.',
  },
  {
    id: 'obs-pers-marcus-osteria',
    domain: 'personal',
    kind: 'prompt',
    session_id: 'sess-pers-food',
    event_at: '2025-02-19T19:45:00Z',
    input:
      'Marcus Chen recommended Osteria Verde in Portland for their handmade wild-mushroom tagliatelle and Nebbiolo wine list.',
  },
  {
    id: 'obs-pers-marcus-roaster',
    domain: 'personal',
    kind: 'prompt',
    session_id: 'sess-pers-food-2',
    event_at: '2025-02-24T11:15:00Z',
    input:
      'Marcus Chen also recommended Coava Coffee Roasters in Portland for a single-origin pour-over espresso flight.',
  },
  {
    id: 'obs-pers-priya-camera',
    domain: 'personal',
    kind: 'prompt',
    session_id: 'sess-pers-photo',
    event_at: '2025-03-22T15:10:00Z',
    input:
      'Priya Nair lent me her Fujifilm X-T5 mirrorless camera with the 23mm f/2 prime lens for my autumn trip to Kyoto.',
  },
  {
    id: 'obs-pers-priya-ryokan',
    domain: 'personal',
    kind: 'prompt',
    session_id: 'sess-pers-photo-2',
    event_at: '2025-03-26T16:40:00Z',
    input:
      'Priya Nair shared her Kyoto Higashiyama wooden ryokan booking recommendation and autumn travel packing checklist.',
  },
  {
    id: 'obs-pers-clara-crust',
    domain: 'personal',
    kind: 'prompt',
    session_id: 'sess-pers-baking-2',
    event_at: '2025-02-04T18:30:00Z',
    input:
      'Aunt Clara chills her all-butter pecan pie crust dough for two hours with a splash of apple cider vinegar so it bakes flaky.',
  },
  {
    id: 'obs-pers-swim-update',
    domain: 'personal',
    kind: 'prompt',
    session_id: 'sess-pers-fitness',
    event_at: '2025-03-17T07:30:00Z',
    input:
      'I no longer take Tuesday evening spin class; now I go to Thursday morning lap swimming at Cedar Aquatic Center.',
  },

  // ============================================================================
  // PERSONAL DISTRACTORS (22 observations — verbose assistant responses & everyday chat)
  // ============================================================================
  {
    id: 'obs-pers-dist-01',
    domain: 'personal',
    kind: 'response',
    session_id: 'sess-pers-coffee',
    event_at: '2025-01-22T08:16:00Z',
    output:
      'That sounds great! When you want to brew a wonderful cup of coffee in the morning, there are so many beans and brewing methods you can try. You can use a French press, an AeroPress, an espresso machine, or a drip brewer. Medium roasts from Colombia and Guatemala are also very popular, and grinding right before brewing makes a huge difference in flavor.',
  },
  {
    id: 'obs-pers-dist-02',
    domain: 'personal',
    kind: 'response',
    session_id: 'sess-pers-pottery-1',
    event_at: '2025-01-12T17:01:00Z',
    output:
      'Pottery is a relaxing and rewarding hobby! Most community studios offer wheel-throwing classes, hand-building tables, glazes, and shared kiln firings. Remember to bring an apron and a towel to every class so you stay comfortable while working with stoneware clay.',
  },
  {
    id: 'obs-pers-dist-03',
    domain: 'personal',
    kind: 'response',
    session_id: 'sess-pers-running',
    event_at: '2025-04-13T11:32:00Z',
    output:
      'Congratulations on your race! After a long run it is important to hydrate with electrolytes, eat a balanced meal with carbohydrates and protein, and do some gentle stretching or foam rolling over the next couple of days.',
  },
  {
    id: 'obs-pers-dist-04',
    domain: 'personal',
    kind: 'response',
    session_id: 'sess-pers-baking',
    event_at: '2025-04-14T19:02:00Z',
    output:
      'Baking bread at home is a lot of fun. Keeping a starter healthy requires regular feedings of flour and water at room temperature, or storing it in the refrigerator between weekend bakes. A Dutch oven helps trap steam for a crisp crust.',
  },
  {
    id: 'obs-pers-dist-05',
    domain: 'personal',
    kind: 'response',
    session_id: 'sess-pers-travel',
    event_at: '2025-02-03T20:12:00Z',
    output:
      'For overnight flights, many travelers also bring a neck pillow, noise-canceling headphones, and an eye mask. Selecting your seat early when booking helps ensure you get the spot you want, whether that is an aisle seat for legroom or a seat near the front of the cabin.',
  },
  {
    id: 'obs-pers-dist-06',
    domain: 'personal',
    kind: 'response',
    session_id: 'sess-pers-home-1',
    event_at: '2025-01-05T12:02:00Z',
    output:
      'If your home internet feels sluggish during video calls, try placing your Wi-Fi router in a central elevated location, using Ethernet for your desk workstation, and checking whether your neighbors overlap on the same 5GHz channel.',
  },
  {
    id: 'obs-pers-dist-07',
    domain: 'personal',
    kind: 'response',
    session_id: 'sess-pers-food',
    event_at: '2025-02-19T19:46:00Z',
    output:
      'Portland has a fantastic food scene with lots of neighborhood Italian spots, food carts, seafood restaurants, and craft bakeries. Making a reservation a week in advance is usually a good idea for Friday and Saturday dinners.',
  },
  {
    id: 'obs-pers-dist-08',
    domain: 'personal',
    kind: 'response',
    session_id: 'sess-pers-photo',
    event_at: '2025-03-22T15:12:00Z',
    output:
      'When packing camera gear for international travel, bring spare batteries, fast SD cards, a compact microfiber cloth, and a lightweight strap. Shooting early in the morning gives softer light and fewer crowds at popular temples and gardens.',
  },
  {
    id: 'obs-pers-dist-09',
    domain: 'personal',
    kind: 'prompt',
    session_id: 'sess-pers-misc-1',
    event_at: '2025-01-19T14:00:00Z',
    input: 'Picked up heirloom tomato seeds, basil, and potting soil for the balcony planter boxes.',
  },
  {
    id: 'obs-pers-dist-10',
    domain: 'personal',
    kind: 'prompt',
    session_id: 'sess-pers-misc-1',
    event_at: '2025-01-27T21:00:00Z',
    input: 'Watched a documentary about deep-sea hydrothermal vents before bed.',
  },
  {
    id: 'obs-pers-dist-11',
    domain: 'personal',
    kind: 'prompt',
    session_id: 'sess-pers-misc-2',
    event_at: '2025-02-01T10:30:00Z',
    input: 'Need to buy olive oil, chickpeas, tahini, lemons, and fresh parsley at the farmers market.',
  },
  {
    id: 'obs-pers-dist-12',
    domain: 'personal',
    kind: 'prompt',
    session_id: 'sess-pers-misc-2',
    event_at: '2025-02-10T18:15:00Z',
    input: 'Played Wingspan and Azul with Sam and Tessa on Friday night.',
  },
  {
    id: 'obs-pers-dist-13',
    domain: 'personal',
    kind: 'prompt',
    session_id: 'sess-pers-misc-3',
    event_at: '2025-02-16T09:00:00Z',
    input: 'Replaced the windshield wipers and topped off washer fluid before the rainstorm.',
  },
  {
    id: 'obs-pers-dist-14',
    domain: 'personal',
    kind: 'prompt',
    session_id: 'sess-pers-misc-3',
    event_at: '2025-02-23T16:40:00Z',
    input: 'Finished reading a biography of Ada Lovelace and started a sci-fi novel set on Europa.',
  },
  {
    id: 'obs-pers-dist-15',
    domain: 'personal',
    kind: 'prompt',
    session_id: 'sess-pers-misc-4',
    event_at: '2025-03-02T11:20:00Z',
    input: 'Cleaned out the hall closet and donated two winter coats to the neighborhood shelter.',
  },
  {
    id: 'obs-pers-dist-16',
    domain: 'personal',
    kind: 'prompt',
    session_id: 'sess-pers-misc-4',
    event_at: '2025-03-08T15:00:00Z',
    input: 'Tried a new Thai green curry recipe with bamboo shoots and Thai basil.',
  },
  {
    id: 'obs-pers-dist-17',
    domain: 'personal',
    kind: 'response',
    session_id: 'sess-pers-health',
    event_at: '2025-03-14T14:05:00Z',
    output:
      'Regular checkups and daily flossing are great habits for long-term dental health. Most dentists recommend visiting every six months for a cleaning and exam.',
  },
  {
    id: 'obs-pers-dist-18',
    domain: 'personal',
    kind: 'prompt',
    session_id: 'sess-pers-misc-5',
    event_at: '2025-03-25T19:00:00Z',
    input: 'Organized my vinyl record shelf alphabetically by jazz and soul artists.',
  },
  {
    id: 'obs-pers-dist-19',
    domain: 'personal',
    kind: 'prompt',
    session_id: 'sess-pers-misc-5',
    event_at: '2025-04-03T12:45:00Z',
    input: 'Ordered a new cast-iron skillet lid and a digital instant-read kitchen thermometer.',
  },
  {
    id: 'obs-pers-dist-20',
    domain: 'personal',
    kind: 'response',
    session_id: 'sess-pers-fitness',
    event_at: '2025-03-17T07:35:00Z',
    output:
      'Swimming is an awesome low-impact cardio workout! Alternating freestyle and pull-buoy sets can build endurance while keeping stress off your knees and ankles.',
  },
  {
    id: 'obs-pers-dist-21',
    domain: 'personal',
    kind: 'prompt',
    session_id: 'sess-pers-misc-6',
    event_at: '2025-04-19T17:10:00Z',
    input: 'Walked through the botanical garden to see the spring camellias and magnolias.',
  },
  {
    id: 'obs-pers-dist-22',
    domain: 'personal',
    kind: 'prompt',
    session_id: 'sess-pers-misc-6',
    event_at: '2025-04-26T20:00:00Z',
    input: 'Made a big batch of roasted butternut squash soup and froze four portions for busy weeknights.',
  },
];

export const REGRESSION_NOTES: RegressionNoteFixture[] = [
  // ============================================================================
  // CODING TARGET NOTES (4 notes)
  // ============================================================================
  {
    id: 'note-code-outbox',
    domain: 'coding',
    type: 'architecture',
    title: 'Transactional Outbox Pattern for Billing Webhooks',
    content:
      'src/workers/webhookDispatcher.ts writes pending Stripe billing events to the outbox table in the same transaction and sends a deterministic idempotency_key header on every retry.',
    event_at: '2025-02-22T15:00:00Z',
    concepts: ['outbox', 'webhooks', 'idempotency'],
    files: ['src/workers/webhookDispatcher.ts'],
  },
  {
    id: 'note-code-argon2',
    domain: 'coding',
    type: 'architecture',
    title: 'Adopt argon2id over bcrypt for Password Hashing',
    content:
      'Selected argon2id (64 MiB memory cost, 3 iterations, parallelism 1) instead of bcrypt because bcrypt silently truncates passwords beyond 72 bytes and is vulnerable to GPU cracking.',
    event_at: '2025-01-18T10:15:00Z',
    concepts: ['security', 'argon2id', 'passwords'],
    files: ['src/auth/passwordHash.ts'],
  },
  {
    id: 'note-code-lru-eviction',
    domain: 'coding',
    type: 'bug',
    title: 'LRU Cache Memory Leak Under Burst Traffic',
    content:
      'src/cache/lruStore.ts leaked memory during traffic bursts because TTL expiration only ran lazily inside get() instead of sweeping expired keys on set().',
    event_at: '2025-03-27T16:00:00Z',
    concepts: ['cache', 'memory-leak', 'ttl'],
    files: ['src/cache/lruStore.ts'],
  },
  {
    id: 'note-code-pgbouncer',
    domain: 'coding',
    type: 'pattern',
    title: 'PgBouncer Transaction Pooling Configuration',
    content:
      'Run PgBouncer in transaction pooling mode and set prepare: false on the Postgres client to prevent cross-session prepared statement collisions.',
    event_at: '2025-02-05T12:00:00Z',
    concepts: ['postgres', 'pgbouncer', 'pooling'],
  },

  // ============================================================================
  // CODING DISTRACTOR NOTES (8 notes)
  // ============================================================================
  {
    id: 'note-code-dist-01',
    domain: 'coding',
    type: 'workflow',
    title: 'Weekly Dependency Audit Checklist',
    content: 'Run npm audit every Monday morning and review Dependabot PRs for patch updates.',
    event_at: '2025-01-08T09:00:00Z',
    concepts: ['dependencies', 'maintenance'],
  },
  {
    id: 'note-code-dist-02',
    domain: 'coding',
    type: 'pattern',
    title: 'Structured JSON Logging Convention',
    content: 'Emit pino JSON logs with trace_id, method, status_code, and elapsed_ms on all HTTP routes.',
    event_at: '2025-01-21T11:00:00Z',
    concepts: ['logging', 'observability'],
  },
  {
    id: 'note-code-dist-03',
    domain: 'coding',
    type: 'fact',
    title: 'Staging Environment Domain Mapping',
    content: 'Staging API runs at staging-api.internal.example and refreshes its seeded dataset every Sunday.',
    event_at: '2025-02-01T14:00:00Z',
    concepts: ['staging', 'infrastructure'],
  },
  {
    id: 'note-code-dist-04',
    domain: 'coding',
    type: 'workflow',
    title: 'Feature Flag Cleanup Policy',
    content: 'Remove graduated feature flags within two sprints after reaching 100 percent rollout.',
    event_at: '2025-02-15T16:00:00Z',
    concepts: ['feature-flags', 'cleanup'],
  },
  {
    id: 'note-code-dist-05',
    domain: 'coding',
    type: 'pattern',
    title: 'Pagination Cursor Encoding',
    content: 'Encode keyset pagination cursors as base64url JSON tuples of created_at and id.',
    event_at: '2025-03-03T10:30:00Z',
    concepts: ['api', 'pagination'],
  },
  {
    id: 'note-code-dist-06',
    domain: 'coding',
    type: 'fact',
    title: 'Local Docker Compose Port Assignments',
    content: 'Local stack binds Postgres to 5432, MinIO to 9000, and Mailhog UI to 8025.',
    event_at: '2025-03-12T09:30:00Z',
    concepts: ['docker', 'ports'],
  },
  {
    id: 'note-code-dist-07',
    domain: 'coding',
    type: 'lesson',
    title: 'Always Pin Transitive Build Actions by Commit SHA',
    content: 'Pin third-party GitHub Actions to full 40-character commit SHAs rather than mutable major tags.',
    event_at: '2025-03-24T13:00:00Z',
    concepts: ['ci', 'supply-chain'],
  },
  {
    id: 'note-code-dist-08',
    domain: 'coding',
    type: 'workflow',
    title: 'Release Changelog Generation',
    content: 'Group release notes into Features, Bug Fixes, and Breaking Changes before tagging.',
    event_at: '2025-04-08T15:00:00Z',
    concepts: ['releases', 'changelog'],
  },

  // ============================================================================
  // PERSONAL TARGET NOTES (4 notes)
  // ============================================================================
  {
    id: 'note-pers-greyhound',
    domain: 'personal',
    type: 'fact',
    title: 'Adopted Greyhound Pepper',
    content:
      'Adopted a 4-year-old retired racing greyhound named Pepper from Pacific Hound Rescue on February 8; she loves her orthopedic bolster bed.',
    event_at: '2025-02-08T13:00:00Z',
    concepts: ['pets', 'greyhound', 'pepper'],
  },
  {
    id: 'note-pers-hike-pref',
    domain: 'personal',
    type: 'preference',
    title: 'Weekend Hiking Trail Preferences',
    content:
      'Prefer shady redwood or pine forest trails under 8 miles for weekend hikes; avoid exposed desert ridges during warm months.',
    event_at: '2025-02-26T09:00:00Z',
    concepts: ['hiking', 'outdoors', 'preference'],
  },
  {
    id: 'note-pers-lisbon-trip',
    domain: 'personal',
    type: 'fact',
    title: 'Lisbon Summer Trip Booking',
    content:
      'Booked TAP Air Portugal flights to Lisbon departing 2025-06-12, staying in Alfama near Miradouro de Santa Luzia.',
    event_at: '2025-04-01T10:00:00Z',
    concepts: ['travel', 'lisbon', 'flights'],
  },
  {
    id: 'note-pers-pecan-pie',
    domain: 'personal',
    type: 'fact',
    title: 'Aunt Clara Pecan Pie Recipe',
    content:
      'Aunt Clara substitutes dark muscovado sugar for corn syrup and adds two teaspoons of Madagascar bourbon vanilla to her pecan pie filling.',
    event_at: '2025-01-30T18:00:00Z',
    concepts: ['baking', 'recipes', 'family'],
  },

  // ============================================================================
  // PERSONAL DISTRACTOR NOTES (6 notes)
  // ============================================================================
  {
    id: 'note-pers-dist-01',
    domain: 'personal',
    type: 'fact',
    title: 'Library Card Renewal Reminder',
    content: 'Municipal public library digital e-book borrowing limit is 10 concurrent holds on Libby.',
    event_at: '2025-01-15T12:00:00Z',
    concepts: ['reading', 'library'],
  },
  {
    id: 'note-pers-dist-02',
    domain: 'personal',
    type: 'fact',
    title: 'Bike Tire Pressure Spec',
    content: 'Commuter gravel bike 38mm tubeless tires ride best at 42 PSI rear and 38 PSI front.',
    event_at: '2025-02-12T10:00:00Z',
    concepts: ['cycling', 'maintenance'],
  },
  {
    id: 'note-pers-dist-03',
    domain: 'personal',
    type: 'fact',
    title: 'Indoor Houseplant Watering Schedule',
    content: 'Water the monstera and pothos once a week in spring; mist the Boston fern every three days.',
    event_at: '2025-03-05T08:00:00Z',
    concepts: ['plants', 'home'],
  },
  {
    id: 'note-pers-dist-04',
    domain: 'personal',
    type: 'preference',
    title: 'Podcast Playback Speed',
    content: 'Usually listen to history and science podcasts at 1.25x speed during evening walks.',
    event_at: '2025-03-18T19:00:00Z',
    concepts: ['podcasts', 'audio'],
  },
  {
    id: 'note-pers-dist-05',
    domain: 'personal',
    type: 'fact',
    title: 'Emergency Flashlight Battery Check',
    content: 'Keep AA lithium batteries and a hand-crank weather radio in the hallway utility bin.',
    event_at: '2025-04-05T11:00:00Z',
    concepts: ['preparedness', 'home'],
  },
  {
    id: 'note-pers-dist-06',
    domain: 'personal',
    type: 'fact',
    title: 'National Parks Annual Pass Expiry',
    content: 'America the Beautiful interagency pass expires at the end of October.',
    event_at: '2025-04-17T14:00:00Z',
    concepts: ['parks', 'travel'],
  },
];

/**
 * 26 hand-written queries: 21 answerable (11 coding + 10 personal across all 5 answerable
 * categories) + 5 unanswerable (2 coding + 3 personal).
 */
export const REGRESSION_QUERIES: RegressionQueryFixture[] = [
  // 1. Code symbols, file paths, and error strings (4 coding)
  {
    id: 'q-sym-pool-busy',
    domain: 'coding',
    category: 'code_symbol',
    q: 'SQLITE_BUSY_SNAPSHOT retry backoff src/db/poolManager.ts',
    relevantIds: ['obs-code-pool-busy', 'obs-code-redis-failover'],
  },
  {
    id: 'q-sym-jwt-grace',
    domain: 'coding',
    category: 'code_symbol',
    q: 'ERR_JWT_EXPIRED_GRACE src/auth/tokenRotation.ts grace window',
    relevantIds: ['obs-code-jwt-grace'],
  },
  {
    id: 'q-sym-dataview',
    domain: 'coding',
    category: 'code_symbol',
    q: 'RangeError Offset is outside the bounds of the DataView frameParser.ts',
    relevantIds: ['obs-code-dataview-err'],
  },
  {
    id: 'q-sym-outbox',
    domain: 'coding',
    category: 'code_symbol',
    q: 'webhookDispatcher.ts outbox idempotency_key Stripe billing',
    relevantIds: ['note-code-outbox'],
  },

  // 2. Stopword-heavy natural-language questions (2 coding + 2 personal)
  {
    id: 'q-stop-argon2',
    domain: 'coding',
    category: 'stopword_heavy',
    q: 'what did we decide about why we should use argon2id instead of bcrypt for the passwords',
    relevantIds: ['note-code-argon2'],
  },
  {
    id: 'q-stop-migration-lock',
    domain: 'coding',
    category: 'stopword_heavy',
    q: 'how did we end up fixing the lock timeout problem in the migration runner',
    relevantIds: ['obs-code-migration-lock'],
  },
  {
    id: 'q-stop-coffee',
    domain: 'personal',
    category: 'stopword_heavy',
    q: 'what kind of coffee beans did I tell you that I like to drink in the morning',
    relevantIds: ['obs-pers-coffee-pref'],
  },
  {
    id: 'q-stop-pottery',
    domain: 'personal',
    category: 'stopword_heavy',
    q: 'where did I say that I go for my pottery classes now that I left the old studio',
    relevantIds: ['obs-pers-pottery-update'],
  },

  // 3. Temporal / date-anchored queries (2 coding + 3 personal — relative, natural-language month, and explicit range)
  {
    id: 'q-temp-incident-2w',
    domain: 'coding',
    category: 'temporal',
    q: 'what production failover happened two weeks ago',
    reference_date: '2025-04-28T12:00:00Z',
    relevantIds: ['obs-code-redis-failover'],
  },
  {
    id: 'q-temp-race-sunday',
    domain: 'personal',
    category: 'temporal',
    q: 'what race did I finish last Sunday',
    reference_date: '2025-04-14T12:00:00Z',
    relevantIds: ['obs-pers-half-marathon'],
  },
  {
    id: 'q-temp-workshop-3w',
    domain: 'personal',
    category: 'temporal',
    q: 'what workshop did I attend three weeks ago',
    reference_date: '2025-05-05T12:00:00Z',
    relevantIds: ['obs-pers-sourdough-workshop'],
  },
  {
    id: 'q-temp-dentist-march',
    domain: 'personal',
    category: 'temporal',
    q: 'what dental appointment did I have in March',
    reference_date: '2025-04-20T12:00:00Z',
    relevantIds: ['obs-pers-dentist-march'],
  },
  {
    id: 'q-temp-csp-range',
    domain: 'coding',
    category: 'temporal',
    q: 'what security headers CSP nonce change did we roll out',
    after: '2025-03-01T00:00:00Z',
    before: '2025-03-31T23:59:59Z',
    relevantIds: ['obs-code-csp-nonce'],
  },

  // 4. Preference and state-update queries (2 coding + 2 personal)
  {
    id: 'q-pref-biome-zod',
    domain: 'coding',
    category: 'preference_update',
    q: 'what TypeScript formatter and API validation library do I prefer',
    relevantIds: ['obs-code-pref-biome'],
  },
  {
    id: 'q-upd-job-queue',
    domain: 'coding',
    category: 'preference_update',
    q: 'what background job queue did we migrate to after BullMQ',
    relevantIds: ['obs-code-update-queue'],
  },
  {
    id: 'q-pref-flight-seat',
    domain: 'personal',
    category: 'preference_update',
    q: 'what seat do I prefer on overnight flights',
    relevantIds: ['obs-pers-flight-seat-pref'],
  },
  {
    id: 'q-upd-home-isp',
    domain: 'personal',
    category: 'preference_update',
    q: 'which home internet provider did I switch to after Comcast',
    relevantIds: ['obs-pers-isp-update'],
  },

  // 5. Multi-fact / entity-linked queries (1 coding + 3 personal — every query requires 2+ records)
  {
    id: 'q-ent-elena-token',
    domain: 'coding',
    category: 'multi_fact_entity',
    q: 'what race condition and rate limiting did Elena Novak raise when reviewing tokenRotation.ts',
    relevantIds: ['obs-code-elena-review', 'obs-code-elena-followup'],
  },
  {
    id: 'q-ent-marcus-portland',
    domain: 'personal',
    category: 'multi_fact_entity',
    q: 'what restaurant and coffee roaster in Portland did Marcus Chen recommend',
    relevantIds: ['obs-pers-marcus-osteria', 'obs-pers-marcus-roaster'],
  },
  {
    id: 'q-ent-priya-kyoto',
    domain: 'personal',
    category: 'multi_fact_entity',
    q: 'what camera gear and Kyoto ryokan recommendation did Priya Nair share with me',
    relevantIds: ['obs-pers-priya-camera', 'obs-pers-priya-ryokan'],
  },
  {
    id: 'q-ent-clara-pecan',
    domain: 'personal',
    category: 'multi_fact_entity',
    q: 'what filling ingredients and crust technique does Aunt Clara use in her pecan pie',
    relevantIds: ['note-pers-pecan-pie', 'obs-pers-clara-crust'],
  },

  // 6. Unanswerable queries (2 coding + 3 personal — zero relevant records in corpus)
  {
    id: 'q-unans-k8s-eks',
    domain: 'coding',
    category: 'unanswerable',
    q: 'which Kubernetes Ingress controller did we deploy on EKS',
    relevantIds: [],
  },
  {
    id: 'q-unans-graphql',
    domain: 'coding',
    category: 'unanswerable',
    q: 'what did the GraphQL federation subgraph timeout log say',
    relevantIds: [],
  },
  {
    id: 'q-unans-violin',
    domain: 'personal',
    category: 'unanswerable',
    q: 'what brand of violin strings did my orchestra teacher recommend',
    relevantIds: [],
  },
  {
    id: 'q-unans-vermont',
    domain: 'personal',
    category: 'unanswerable',
    q: 'what is the Wi-Fi password for the ski cabin in Vermont',
    relevantIds: [],
  },
  {
    id: 'q-unans-montreal',
    domain: 'personal',
    category: 'unanswerable',
    q: 'when is my cousin wedding reception in Montreal',
    relevantIds: [],
  },
];
