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

function nextPage(pagination, category) {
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
  const filters = next.searchParams.getAll('category');
  requireCondition(category ? filters.length === 1 && filters[0] === category : !filters.length,
    'Pagination changed the category filter');
  const filter = category ? '&category=' + encodeURIComponent(category) : '';
  return new URL(archive + '?offset=' + offset + filter + '&format=json', origin).href;
}

async function scan(loadPage, now, category = null, revision = null) {
  const records = new Map();
  const paths = new Set();
  const visited = new Set();
  const counts = { speaking: 0, media: 0, publications: 0, total: 0 };
  const listing = category ? archive + '/category/' + encodeURIComponent(category) : archive;
  let url = new URL(listing + '?format=json', origin).href;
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
    requireCondition((page.categoryFilter ?? null) === category, 'Unexpected category listing');
    requireCondition(revision === null || meta.updatedOn === revision, 'Revision changed between listings');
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
      requireCondition(!records.has(item.id) && !paths.has(path), 'Duplicate Squarespace item ID or canonical path');
      paths.add(path);
      const categories = item.categories;
      requireCondition(Array.isArray(categories) && categories.length > 0 &&
        new Set(categories).size === categories.length &&
        categories.every(category => Object.hasOwn(categoryKeys, category)), 'Unexpected native category');
      requireCondition(!category || categories.includes(category), 'Item outside requested category');
      records.set(item.id, { path, categories: [...categories].sort() });
      for (const name of categories) counts[categoryKeys[name]] += 1;
    }
    url = nextPage(pagination, category);
    requireCondition(!url || page.items.length === pagination.pageSize, 'Short page before pagination ended');
  }
  counts.total = records.size;
  return { records, counts, pages: visited.size, head };
}

export async function collect(loadPage, now = Date.now()) {
  const { records, counts, pages, head } = await scan(loadPage, now);
  validateCounts(counts);
  requireCondition(counts.total <= head.total, 'Published records exceed collection total');
  if (counts.total < head.total) {
    // Each native listing has its own pagination, ID set and path set. Cross-listed
    // items must occur once in every assigned listing with the same full metadata.
    const listingPages = {};
    for (const name of Object.keys(categoryKeys)) {
      const listing = await scan(loadPage, now, name, head.revision);
      listingPages[name] = listing.pages;
      requireCondition(listing.records.size === counts[categoryKeys[name]],
        'Membership count mismatch in ' + name);
      for (const [id, item] of listing.records) {
        const master = records.get(id);
        requireCondition(master && master.path === item.path &&
          master.categories.join('|') === item.categories.join('|'),
        'Published ID, path or categories disagree in ' + name);
      }
    }
    console.log('Reconciled Squarespace metadata with independent category listings',
      JSON.stringify({ reported: head.total, published: counts.total, listingPages }));
  }
  return { counts, pages };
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
