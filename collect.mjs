import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const origin = 'https://www.danielkaniewski.com';
const archive = '/thought-leadership';
const collectionId = '6b0840aa170ecc4d5d6fdd38';
const siteId = '696161fb5704434f4e790b00';
const categoryKeys = { Speaking: 'speaking', Media: 'media', Publications: 'publications' };
const fields = ['speaking', 'media', 'publications', 'total'];
export const launchBaseline = Object.freeze({ speaking: 129, media: 247, publications: 112, total: 484 });

function requireCondition(condition, message) {
  if (!condition) throw new Error(message);
}

export function validateCounts(counts) {
  const { speaking, media, publications, total } = counts;
  requireCondition(fields.every(key => Number.isSafeInteger(counts[key]) && counts[key] > 0),
    'Invalid aggregate values');
  requireCondition(Math.max(speaking, media, publications) <= total && speaking + media + publications >= total,
    'Inconsistent category memberships');
}

function nextPage(pagination) {
  if (pagination.nextPage === false || pagination.nextPage === undefined) {
    requireCondition(!pagination.nextPageUrl, 'Terminal page also provides a next URL');
    return null;
  }
  requireCondition(pagination.nextPage === true && typeof pagination.nextPageUrl === 'string',
    'Invalid next-page marker');
  const next = new URL(pagination.nextPageUrl, origin);
  const offset = next.searchParams.get('offset');
  requireCondition(next.origin === origin && next.pathname === archive && !next.username && !next.password &&
    /^[0-9]{1,16}$/.test(offset ?? '') && next.searchParams.getAll('offset').length === 1,
  'Unexpected pagination URL');
  return new URL(archive + '?offset=' + offset + '&format=json', origin).href;
}

export async function collect(loadPage, now = Date.now()) {
  const ids = new Set();
  const paths = new Set();
  const visited = new Set();
  const counts = { speaking: 0, media: 0, publications: 0, total: 0 };
  let url = new URL(archive + '?format=json', origin).href;
  let head;
  while (url) {
    requireCondition(visited.size < 250 && !visited.has(url), 'Pagination repeated or exceeded its safety limit');
    visited.add(url);
    const page = await loadPage(url, visited.size);
    const meta = page?.collection;
    requireCondition(page?.website?.id === siteId && meta?.id === collectionId &&
      meta.fullUrl === archive && meta.enabled === true && meta.draft === false && meta.passwordProtected === false &&
      !page?.pagePreviewContext?.isPreviewMode &&
      Number.isSafeInteger(meta.itemCount) && Number.isSafeInteger(meta.updatedOn), 'Unexpected public collection metadata');
    head ??= { total: meta.itemCount, revision: meta.updatedOn };
    requireCondition(head.total === meta.itemCount && head.revision === meta.updatedOn, 'Collection changed during scan');
    const pagination = page.pagination;
    requireCondition(pagination && Number.isSafeInteger(pagination.pageSize) && pagination.pageSize > 0 &&
      Array.isArray(page.items) && page.items.length > 0 && page.items.length <= pagination.pageSize,
    'Unexpected page size');

    for (const item of page.items) {
      requireCondition(item?.collectionId === collectionId && item.recordType === 1 && item.workflowState === 1 &&
        Number.isSafeInteger(item.publishOn) && item.publishOn <= now && /^[a-f0-9]{24}$/.test(item.id ?? ''),
      'Item is invalid or is outside the published collection');
      requireCondition(typeof item.fullUrl === 'string' &&
        /^\/thought-leadership\/(?:thought-leadership\/)?[^/?#]+\/?$/.test(item.fullUrl),
      'Invalid canonical item path');
      const path = item.fullUrl.replace(/\/$/, '');
      requireCondition(!ids.has(item.id) && !paths.has(path), 'Duplicate Squarespace item ID or canonical path');
      ids.add(item.id);
      paths.add(path);
      const categories = item.categories;
      requireCondition(Array.isArray(categories) && categories.length > 0 &&
        new Set(categories).size === categories.length &&
        categories.every(category => Object.hasOwn(categoryKeys, category)), 'Unexpected native category');
      for (const category of categories) counts[categoryKeys[category]] += 1;
    }
    url = nextPage(pagination);
    requireCondition(!url || page.items.length === pagination.pageSize, 'Short page before pagination ended');
  }
  counts.total = ids.size;
  requireCondition(counts.total === head?.total, 'Unique item count differs from Squarespace collection total');
  validateCounts(counts);
  return { counts, pages: visited.size };
}

export function validateDelta(current, previous, allowReviewedChange = false) {
  validateCounts(current);
  validateCounts(previous ?? launchBaseline);
  for (const key of fields) {
    if (!previous) {
      requireCondition(current[key] === launchBaseline[key], 'Initial collection does not match the reconciled launch counts');
    } else if (!allowReviewedChange) {
      const delta = current[key] - previous[key];
      const maxRise = Math.max(20, Math.ceil(previous[key] * 0.15));
      requireCondition(delta >= -5 && delta <= maxRise, 'Unexpected change in ' + key + ' count (' + delta + ')');
    }
  }
}

async function loadPage(url, page) {
  let response;
  try {
    response = await fetch(url, {
      redirect: 'error', credentials: 'omit', headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(12000),
    });
  } catch {
    throw new Error('Squarespace request failed or timed out on page ' + page);
  }
  requireCondition(response.ok, 'Squarespace returned HTTP ' + response.status + ' on page ' + page);
  requireCondition(response.headers.get('content-type')?.includes('application/json'), 'Unexpected content type on page ' + page);
  try {
    return await response.json();
  } catch {
    throw new Error('Invalid JSON on page ' + page);
  }
}

async function main() {
  const started = Date.now();
  const previous = await readFile('snapshot.json', 'utf8').then(JSON.parse, error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  const { counts, pages } = await collect(loadPage, started);
  validateDelta(counts, previous, process.env.REVIEWED_CHANGE === 'true');
  if (process.env.CHECK_ONLY === 'true') {
    console.log('Validation-only run. No snapshot created.');
  } else {
    await mkdir('dist', { recursive: true });
    await writeFile('dist/snapshot.json', JSON.stringify({ ...counts, updatedAt: new Date().toISOString() }) + '\n');
  }
  console.log(JSON.stringify({ ...counts, pages, elapsedSeconds: (Date.now() - started) / 1000 }));
}

if (typeof process !== 'undefined' && process.argv[1] &&
    import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    console.error('Refresh stopped:', error.message);
    process.exitCode = 1;
  });
}

