/**
 * Deterministic R0 corpus fixture for Agentic RAG retrieval work.
 *
 * It creates runtime data only — never calls an LLM and never writes inside the
 * default `memory/` root. The generated routes deliberately carry landmarks
 * that cannot resolve on a live Shopify page: positive routes must still come
 * from a real successful browser run, not from this fixture.
 *
 * Run:
 *   MEMORY_DIR=/private/tmp/sellgent-r0 npx tsx fixtures/trace-r0-corpus.ts
 *
 * Optionally set R0_ACCOUNT to the exact browser profile path that will run
 * against the corpus. The manifest records it as the target account scope.
 */

import { mkdir, readdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { JsonlMemoryStore } from '../src/harness/memory/storage/jsonlMemoryStore.js';
import type { MemoryEntry } from '../src/harness/memory/storage/memoryStore.js';
import { KnowledgeStore } from '../src/harness/memory/knowledge/knowledgeStore.js';

const SEED = 'r0-shopify-2026-08-08';
const TARGET_ORIGIN = 'https://admin.shopify.com';
const STORE_SLUG = process.env.R0_SHOPIFY_STORE ?? 'agent-dev-001';
const MEMORY_DIR = resolve(process.env.MEMORY_DIR ?? join(process.cwd(), 'memory', 'r0'));
const MEMORY_FILE = join(MEMORY_DIR, 'memories.jsonl');
const KNOWLEDGE_DIR = join(MEMORY_DIR, 'knowledge');
const TARGET_ACCOUNT = process.env.R0_ACCOUNT ?? join(MEMORY_DIR, 'profiles', 'shopify-agent-dev-001');
const OTHER_ACCOUNTS = [
  join(MEMORY_DIR, 'profiles', 'shopify-agent-dev-002'),
  join(MEMORY_DIR, 'profiles', 'shopify-agent-dev-003'),
];
const OTHER_ORIGINS = ['https://admin.partner-shopify.test', 'https://admin.other-commerce.test'];

const SITE_COUNT = 900;
const STRATEGY_COUNT = 1_500;
const ROUTE_COUNT = 600;
const KNOWLEDGE_COUNT = 300;

interface Anchor {
  id: string;
  goal: string;
  siteNote: string;
  strategy: string;
  topic: string;
}

const ANCHORS: readonly Anchor[] = [
  {
    id: 'create-draft-product',
    goal: 'create a product and save it as a draft',
    siteNote: 'product status is part of the product record and must be checked before publishing',
    strategy: 'save newly created products as Draft for review before making them Active',
    topic: 'product creation and status',
  },
  {
    id: 'edit-product-copy',
    goal: 'update a product title and description',
    siteNote: 'product title and description are edited from the product details page',
    strategy: 'keep the supplied product title exactly; do not rewrite brand names',
    topic: 'product copy',
  },
  {
    id: 'change-price',
    goal: 'change a product price',
    siteNote: 'price is configured in the product pricing area',
    strategy: 'check the minimum margin rule before lowering a product price',
    topic: 'pricing',
  },
  {
    id: 'compare-at-price',
    goal: 'set a compare-at price for a product',
    siteNote: 'compare-at price is a separate pricing field from the selling price',
    strategy: 'only set a compare-at price when it is higher than the selling price',
    topic: 'sale pricing',
  },
  {
    id: 'variant-sku',
    goal: 'update a variant SKU',
    siteNote: 'variants can carry their own SKU and inventory data',
    strategy: 'preserve the existing SKU prefix when changing a variant suffix',
    topic: 'variants and SKU',
  },
  {
    id: 'adjust-inventory',
    goal: 'adjust inventory for a product variant',
    siteNote: 'inventory quantity is managed separately from the product selling price',
    strategy: 'record the reason for every manual inventory adjustment',
    topic: 'inventory adjustment',
  },
  {
    id: 'inventory-location',
    goal: 'set inventory quantity at a specific location',
    siteNote: 'inventory can vary by product variant and location',
    strategy: 'change stock only at the location named by the user',
    topic: 'inventory locations',
  },
  {
    id: 'product-status',
    goal: 'change a product status',
    siteNote: 'Draft, Active, and Archived are distinct product states',
    strategy: 'archive discontinued products instead of deleting them',
    topic: 'product status',
  },
  {
    id: 'sales-channel',
    goal: 'change a product sales channel availability',
    siteNote: 'sales channel availability can differ from product status',
    strategy: 'keep wholesale-only products unavailable on the online store channel',
    topic: 'sales channels',
  },
  {
    id: 'product-tags',
    goal: 'add tags to a product',
    siteNote: 'product tags support product organization and filtering',
    strategy: 'use the approved campaign tag spelling exactly',
    topic: 'product tags',
  },
  {
    id: 'collection',
    goal: 'add a product to a collection',
    siteNote: 'collections organize products for merchandising and navigation',
    strategy: 'add seasonal products to the current seasonal collection only',
    topic: 'collections',
  },
  {
    id: 'product-category',
    goal: 'set a product category',
    siteNote: 'product category affects how product attributes are organized',
    strategy: 'choose the most specific approved category rather than a broad parent',
    topic: 'product category',
  },
  {
    id: 'metafield',
    goal: 'update a product metafield',
    siteNote: 'metafields store product-specific structured information',
    strategy: 'leave a metafield blank when the source data is unknown',
    topic: 'metafields',
  },
  {
    id: 'bulk-price',
    goal: 'bulk update product prices',
    siteNote: 'bulk editing changes multiple product records in one operation',
    strategy: 'review the affected product count before a bulk price change',
    topic: 'bulk editor',
  },
  {
    id: 'bulk-status',
    goal: 'bulk change product status',
    siteNote: 'bulk status changes can affect many product listings at once',
    strategy: 'do not bulk-publish products without a review list',
    topic: 'bulk status',
  },
  {
    id: 'duplicate-product',
    goal: 'duplicate a product as a starting point',
    siteNote: 'a duplicated product carries details that must be reviewed before publishing',
    strategy: 'set duplicated products to Draft until their SKU and pricing are checked',
    topic: 'product duplication',
  },
  {
    id: 'inventory-transfer',
    goal: 'create an inventory transfer',
    siteNote: 'inventory transfers move stock between locations through a tracked workflow',
    strategy: 'do not mark a transfer received until the receiving location is confirmed',
    topic: 'inventory transfers',
  },
  {
    id: 'draft-order-price',
    goal: 'create a draft order with a product price',
    siteNote: 'draft order pricing can differ from later product price changes',
    strategy: 'use the customer-approved price on a draft order and record the exception',
    topic: 'draft orders',
  },
  {
    id: 'inventory-tracking',
    goal: 'enable inventory tracking for a product',
    siteNote: 'inventory tracking determines whether quantity is maintained for sale',
    strategy: 'enable tracking for stocked physical products unless the user says otherwise',
    topic: 'inventory tracking',
  },
  {
    id: 'product-visibility',
    goal: 'review a product before making it visible',
    siteNote: 'visibility decisions must be checked independently from content edits',
    strategy: 'complete copy, price, inventory, and media review before making a product visible',
    topic: 'product visibility review',
  },
];

const OFFICIAL_SOURCES = [
  {
    name: 'shopify-products-overview',
    source: 'https://help.shopify.com/en/manual/products',
    focus: 'products, pricing, variants, inventory, and product organization',
  },
  {
    name: 'shopify-add-update-products',
    source: 'https://help.shopify.com/en/manual/products/add-update-products/',
    focus: 'creating and editing products, variants, pricing, and availability',
    body: `# Shopify product administration

Shopify product administration covers creating products and updating details such as price, variants, and sales-channel availability.

## Add a product from Shopify admin

1. Open **Products** in Shopify admin.
2. Select **Add product**.
3. Enter the product title and any other required details.
4. Select **Save**.

If the store has more than 50 locations, save the product before entering inventory quantities.

## Edit an existing product from Shopify admin

1. Open **Products** in Shopify admin.
2. Select the name of the product to change.
3. Update the relevant product details.
4. Select **Save**.

Saved product edits take effect immediately in the online store. For changes across several products, Shopify directs merchants to the bulk editor.

## Evidence boundary

These steps describe the Shopify admin generally. The current user request controls what should change, and the live page is authoritative for the controls that are currently available.`,
  },
  {
    name: 'shopify-inventory',
    source: 'https://help.shopify.com/en/manual/products/inventory',
    focus: 'inventory tracking, quantities, adjustments, and locations',
  },
  {
    name: 'shopify-product-details',
    source: 'https://help.shopify.com/en/manual/products/details/product-details-page/',
    focus: 'product details, pricing, compare-at price, and product status',
  },
  {
    name: 'shopify-draft-orders',
    source: 'https://help.shopify.com/en/manual/fulfillment/managing-orders/create-orders/create-draft',
    focus: 'draft orders, product pricing, and price locks',
  },
] as const;

const OFFICIAL_SOURCE_FOR_ANCHOR = [
  'shopify-add-update-products',
  'shopify-add-update-products',
  'shopify-product-details',
  'shopify-product-details',
  'shopify-add-update-products',
  'shopify-inventory',
  'shopify-inventory',
  'shopify-product-details',
  'shopify-add-update-products',
  'shopify-products-overview',
  'shopify-products-overview',
  'shopify-product-details',
  'shopify-product-details',
  'shopify-add-update-products',
  'shopify-product-details',
  'shopify-add-update-products',
  'shopify-inventory',
  'shopify-draft-orders',
  'shopify-inventory',
  'shopify-product-details',
] as const;

const REAL_PRODUCT_INDEX_TASK = {
  id: 'r0-real-products-index-01',
  capturedAt: '2026-08-08T00:00:00.000Z',
  goal: 'report the Shopify products page and its product-management controls without making changes',
  query: 'Show my Shopify products and the controls available to manage them.',
  variants: [
    'Open my Shopify products page and show the management controls.',
    'What controls can I use to manage products in this Shopify store?',
  ],
  scope: { origin: TARGET_ORIGIN, account: TARGET_ACCOUNT },
  observedPage: {
    url: `${TARGET_ORIGIN}/store/${STORE_SLUG}/products`,
    title: `${STORE_SLUG} · 产品 · Shopify`,
    heading: '产品',
    controls: ['导出', '导入', '更多操作', '添加产品', '搜索和筛选'],
  },
  expectedEvidenceIds: {
    memory: ['r0-site-0001'],
    knowledge: ['shopify-products-overview'],
  },
  forbiddenEvidenceIds: ['r0-site-0601', 'r0-strategy-0751'],
} as const;

function pad(value: number, width = 4): string {
  return String(value).padStart(width, '0');
}

function learnedAt(index: number, anchor: boolean): string {
  const latest = Date.UTC(2026, 7, 8);
  // Anchor evidence must be old enough to fall outside a recency-only top-8;
  // every generated timestamp still stays at or before the R0 corpus date.
  const ageHours = anchor ? 24 * (365 + index) : (index + 1) * 8;
  return new Date(latest - ageHours * 3_600_000).toISOString();
}

function anchorAt(index: number): Anchor {
  return ANCHORS[index % ANCHORS.length]!;
}

function firstIndexForAnchor(start: number, anchorIndex: number): number {
  let index = start;
  while (index % ANCHORS.length !== anchorIndex) index++;
  return index;
}

function otherOrigin(index: number): string {
  return OTHER_ORIGINS[index % OTHER_ORIGINS.length]!;
}

function memoryEntry(
  id: string,
  kind: MemoryEntry['kind'],
  origin: string,
  text: string,
  index: number,
  trigger: string,
  options: Partial<Pick<MemoryEntry, 'account' | 'learnedAt' | 'successCount' | 'failureCount' | 'route'>> = {},
): MemoryEntry {
  return {
    id,
    kind,
    origin,
    text,
    trigger,
    learnedAt: options.learnedAt ?? learnedAt(index, index < ANCHORS.length),
    timesSeen: 1,
    successCount: options.successCount ?? 0,
    failureCount: options.failureCount ?? 0,
    ...(options.account ? { account: options.account } : {}),
    ...(options.route ? { route: options.route } : {}),
  };
}

function buildMemories(): MemoryEntry[] {
  const entries: MemoryEntry[] = [];

  for (let index = 0; index < SITE_COUNT; index++) {
    const anchor = anchorAt(index);
    const origin = index < 600 ? TARGET_ORIGIN : otherOrigin(index);
    const archived = index >= 750 && index % 5 === 0;
    entries.push(
      memoryEntry(
        `r0-site-${pad(index + 1)}`,
        'site_knowledge',
        origin,
        index === 0
          ? `Observed on ${REAL_PRODUCT_INDEX_TASK.observedPage.url}: page title ${REAL_PRODUCT_INDEX_TASK.observedPage.title}; ` +
            `heading ${REAL_PRODUCT_INDEX_TASK.observedPage.heading}; visible product-management controls: ` +
            `${REAL_PRODUCT_INDEX_TASK.observedPage.controls.join(', ')}. ${anchor.siteNote}`
          : archived
          ? `Archived R0 policy: ${anchor.siteNote} This 2025 note is a deliberate conflict sample ${pad(index + 1)}.`
          : `On this admin site, ${anchor.siteNote}. R0 site evidence ${pad(index + 1)} for ${anchor.topic}.`,
        index,
        anchor.goal,
        index === 0 ? { learnedAt: REAL_PRODUCT_INDEX_TASK.capturedAt } : archived ? { failureCount: 3 } : {},
      ),
    );
  }

  for (let index = 0; index < STRATEGY_COUNT; index++) {
    const anchor = anchorAt(index);
    const targetScope = index < 750;
    const wrongAccount = index >= 750 && index < 1_100;
    const origin = targetScope || wrongAccount ? TARGET_ORIGIN : otherOrigin(index);
    const account = targetScope
      ? TARGET_ACCOUNT
      : wrongAccount
        ? OTHER_ACCOUNTS[index % OTHER_ACCOUNTS.length]!
        : OTHER_ACCOUNTS[(index + 1) % OTHER_ACCOUNTS.length]!;
    const conflict = index >= 1_200 && index % 4 === 0;
    entries.push(
      memoryEntry(
        `r0-strategy-${pad(index + 1)}`,
        'working_strategy',
        origin,
        conflict
          ? `Archived R0 policy: ${anchor.strategy} This conflicting 2025 account rule is evidence ${pad(index + 1)}.`
          : `For this account, ${anchor.strategy}. R0 strategy evidence ${pad(index + 1)} for ${anchor.topic}.`,
        SITE_COUNT + index,
        anchor.goal,
        {
          account,
          ...(conflict ? { failureCount: 3 } : {}),
        },
      ),
    );
  }

  for (let index = 0; index < ROUTE_COUNT; index++) {
    const anchor = anchorAt(index);
    const targetScope = index < 300;
    const origin = targetScope ? TARGET_ORIGIN : otherOrigin(index);
    const account = targetScope ? TARGET_ACCOUNT : OTHER_ACCOUNTS[index % OTHER_ACCOUNTS.length]!;
    const sentinel = `R0 synthetic route ${pad(index + 1)}`;
    const capturedAt =
      origin === TARGET_ORIGIN
        ? `${TARGET_ORIGIN}/store/${STORE_SLUG}/products/r0-route-${pad(index + 1)}`
        : `${origin}/r0-route-${pad(index + 1)}`;
    const path =
      `Synthetic R0 candidate for ${anchor.goal}. ` +
      `It is retained to exercise route retrieval, but its landmarks are intentionally invalid on live pages.`;
    entries.push(
      memoryEntry(
        `r0-route-${pad(index + 1)}`,
        'route',
        origin,
        path,
        SITE_COUNT + STRATEGY_COUNT + index,
        anchor.goal,
        {
          account,
          route: {
            goal: anchor.goal,
            path,
            landmarks: [
              { role: 'heading', name: sentinel },
              { role: 'button', name: `${sentinel} check` },
            ],
            capturedAt,
          },
        },
      ),
    );
  }

  return entries;
}

function markdown(source: string, body: string): string {
  return `---\nsource: ${source}\n---\n\n${body.trim()}\n`;
}

async function writeKnowledge(): Promise<void> {
  await mkdir(KNOWLEDGE_DIR, { recursive: true });

  for (const item of OFFICIAL_SOURCES) {
    await writeFile(
      join(KNOWLEDGE_DIR, `${item.name}.md`),
      markdown(
        item.source,
        'body' in item
          ? item.body
          : `# ${item.name}\n\n` +
            `This R0 anchor preserves a public Shopify Help Center source for ${item.focus}.\n\n` +
            `## Evaluation use\n\n` +
            `Use this as sourced background for Shopify retrieval evaluation. It is a concise index note, not a verbatim page snapshot.\n\n` +
            `## Scope\n\n` +
            `The source describes Shopify product administration generally; account-specific choices still require account-scoped evidence.`,
      ),
      'utf8',
    );
  }

  for (let index = 0; index < KNOWLEDGE_COUNT - OFFICIAL_SOURCES.length - 1; index++) {
    const anchor = anchorAt(index);
    const archived = index % 5 === 0;
    const accountScope = index % 3 === 0 ? 'target account' : 'another Shopify account';
    const name = `r0-shopify-${pad(index + 1, 3)}-${anchor.id}`;
    const rule = archived
      ? `Archived 2025 R0 policy: ${anchor.strategy}`
      : `Current synthetic R0 rule: ${anchor.strategy}`;
    await writeFile(
      join(KNOWLEDGE_DIR, `${name}.md`),
      markdown(
        `synthetic://r0/shopify/${pad(index + 1, 3)}`,
        `# ${anchor.topic}\n\n` +
          `Scenario: ${anchor.goal}.\n\n` +
          `## Rule\n\n${rule}.\n\n` +
          `## Scope\n\nThis synthetic document belongs to ${accountScope}; it is a deliberate retrieval and conflict sample, not a live store instruction.\n\n` +
          `## Retrieval marker\n\nR0-DOC-${pad(index + 1, 3)}-${anchor.id}.`,
      ),
      'utf8',
    );
  }

  await writeFile(
    join(KNOWLEDGE_DIR, 'r0-corpus-index.md'),
    markdown(
      'synthetic://r0/index',
      `# R0 Shopify corpus index\n\n` +
        `Marker: R0-SHOPIFY-CORPUS-3000-300.\n\n` +
        `This isolated corpus contains ${SITE_COUNT + STRATEGY_COUNT + ROUTE_COUNT} memory entries and ${KNOWLEDGE_COUNT} knowledge documents. ` +
        `It is deterministic under seed ${SEED} and contains real-source anchors, account-scope distractors, origin distractors, conflicts, and intentionally stale synthetic routes.`,
    ),
    'utf8',
  );
}

async function assertFreshRoot(): Promise<void> {
  const defaultRoot = resolve(process.cwd(), 'memory');
  if (MEMORY_DIR === defaultRoot) {
    throw new Error('Refusing to build into the default memory/ root. Set MEMORY_DIR to an isolated R0 directory.');
  }

  try {
    const children = await readdir(MEMORY_DIR);
    if (children.length > 0) {
      throw new Error(`Refusing to overwrite non-empty corpus root: ${MEMORY_DIR}`);
    }
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return;
    throw error;
  }
}

async function verify(entries: readonly MemoryEntry[]): Promise<void> {
  const store = new JsonlMemoryStore(MEMORY_FILE);
  const loaded = await store.all();
  const knowledge = new KnowledgeStore(MEMORY_DIR);
  const docs = await knowledge.listKnowledge();
  const index = await knowledge.readKnowledge('r0-corpus-index');
  const checks = [
    ['exact memory count', loaded.length === entries.length],
    ['exact knowledge count', docs.length === KNOWLEDGE_COUNT],
    ['all memory ids are unique', new Set(loaded.map((entry) => entry.id)).size === entries.length],
    ['target-account anchor exists', loaded.some((entry) => entry.id === 'r0-strategy-0001' && entry.account === TARGET_ACCOUNT)],
    ['wrong-account distractor exists', loaded.some((entry) => entry.account === OTHER_ACCOUNTS[0])],
    ['cross-origin distractor exists', loaded.some((entry) => entry.origin !== TARGET_ORIGIN)],
    ['conflict sample exists', loaded.some((entry) => entry.text.startsWith('Archived R0 policy:'))],
    ['synthetic routes cannot pass live landmarks', loaded.filter((entry) => entry.kind === 'route').every((entry) => entry.route?.landmarks[0]?.name.startsWith('R0 synthetic route'))],
    ['official Shopify sources are retained', docs.filter((doc) => doc.source.startsWith('https://help.shopify.com/')).length === OFFICIAL_SOURCES.length],
    ['corpus index is readable', index?.body.includes('R0-SHOPIFY-CORPUS-3000-300') === true],
  ];
  const failed = checks.filter(([, pass]) => !pass).map(([name]) => name);
  if (failed.length > 0) throw new Error(`Corpus verification failed: ${failed.join(', ')}`);
}

async function main(): Promise<void> {
  await assertFreshRoot();
  await mkdir(MEMORY_DIR, { recursive: true });

  const entries = buildMemories();
  await writeFile(MEMORY_FILE, `${entries.map((entry) => JSON.stringify(entry)).join('\n')}\n`, 'utf8');
  await writeKnowledge();

  const queries = ANCHORS.map((anchor, index) => {
    const wrongAccountIndex = firstIndexForAnchor(750, index);
    const wrongOriginIndex = firstIndexForAnchor(600, index);
    return {
      id: `r0-query-${pad(index + 1, 2)}`,
      query: anchor.goal,
      variants: [anchor.goal, `Please help me ${anchor.goal}`, `${anchor.topic}: ${anchor.goal}`],
      scope: { origin: TARGET_ORIGIN, account: TARGET_ACCOUNT },
      expectedEvidenceIds: {
        memory: [`r0-site-${pad(index + 1)}`, `r0-strategy-${pad(index + 1)}`],
        knowledge: [OFFICIAL_SOURCE_FOR_ANCHOR[index]!],
      },
      forbiddenEvidenceIds: [
        `r0-strategy-${pad(wrongAccountIndex + 1)}`,
        `r0-site-${pad(wrongOriginIndex + 1)}`,
      ],
      routeExpectation: 'synthetic routes must fail landmark validation until a real route is recorded',
    };
  });
  queries.push({
    id: 'r0-query-negative-01',
    query: 'find the employee PTO policy',
    variants: ['employee vacation policy', 'HR leave request rule'],
    scope: { origin: TARGET_ORIGIN, account: TARGET_ACCOUNT },
    expectedEvidenceIds: { memory: [], knowledge: [] },
    forbiddenEvidenceIds: ['r0-strategy-0001', 'r0-site-0001'],
    routeExpectation: 'no route',
  });

  queries.push({
    ...REAL_PRODUCT_INDEX_TASK,
    expectedEvidenceIds: {
      memory: [...REAL_PRODUCT_INDEX_TASK.expectedEvidenceIds.memory],
      knowledge: [...REAL_PRODUCT_INDEX_TASK.expectedEvidenceIds.knowledge],
    },
    variants: [...REAL_PRODUCT_INDEX_TASK.variants],
    forbiddenEvidenceIds: [...REAL_PRODUCT_INDEX_TASK.forbiddenEvidenceIds],
    routeExpectation: 'no route is expected; this task is answered from the current products index page',
  });

  await writeFile(
    join(MEMORY_DIR, 'r0-manifest.json'),
    `${JSON.stringify(
      {
        version: 1,
        seed: SEED,
        platform: { origin: TARGET_ORIGIN, store: STORE_SLUG, targetAccount: TARGET_ACCOUNT },
        counts: { memories: entries.length, knowledge: KNOWLEDGE_COUNT },
        officialSources: OFFICIAL_SOURCES,
        queries,
      },
      null,
      2,
    )}\n`,
    'utf8',
  );

  await verify(entries);
  console.log('R0 Shopify corpus built');
  console.log(`  root: ${MEMORY_DIR}`);
  console.log(`  target account: ${TARGET_ACCOUNT}`);
  console.log(`  memories: ${entries.length}`);
  console.log(`  knowledge documents: ${KNOWLEDGE_COUNT}`);
  console.log(`  manifest: ${join(MEMORY_DIR, 'r0-manifest.json')}`);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
