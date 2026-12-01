import { Repo, listRepos, searchVector, searchFTS } from './storage.js';
import { sortRepos, SortField, SortOrder } from './sort.js';

export interface SearchOptions {
  language?: string;
  topic?: string;
  starredAfter?: string;
  starredBefore?: string;
  sort?: SortField;
  order?: SortOrder;
}

function dedup(repos: Repo[]): Repo[] {
  const seen = new Set<string>();
  return repos.filter(r => {
    if (seen.has(r.full_name)) return false;
    seen.add(r.full_name);
    return true;
  });
}

/** Standard RRF constant from Cormack et al. */
export const RRF_K = 60;

/**
 * Maximum squared L2 distance for vector candidates when sorting by a
 * non-relevance field (stars/forks/starred/updated). For unit-normalized
 * embeddings (d = 2 - 2*cos), 1.2 corresponds to cosine similarity >= 0.4,
 * preventing unrelated high-star repos from dominating sorted query results.
 */
export const NON_RELEVANCE_MAX_VECTOR_DISTANCE = 1.2;

export function reciprocalRankFusion(lists: Repo[][], k = RRF_K): Repo[] {
  const scores = new Map<string, number>();
  const repos = new Map<string, Repo>();

  for (const list of lists) {
    list.forEach((repo, index) => {
      repos.set(repo.full_name, repo);
      const rank = index + 1;
      scores.set(repo.full_name, (scores.get(repo.full_name) ?? 0) + 1 / (k + rank));
    });
  }

  return [...scores.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([fullName]) => repos.get(fullName)!);
}

export async function hybridSearch(query: string, limit = 20, options: SearchOptions = {}): Promise<Repo[]> {
  const trimmed = query.trim();
  const sort = options.sort ?? 'relevance';
  const order = options.order ?? 'desc';
  const hasStructuredFilters = Boolean(
    options.language || options.topic || options.starredAfter || options.starredBefore
  );

  if (!trimmed) {
    const repos = await listRepos({
      language: options.language,
      topic: options.topic,
      starredAfter: options.starredAfter,
      starredBefore: options.starredBefore,
      limit: sort === 'relevance' ? limit : undefined,
    });
    const sorted = sortRepos(repos, sort, order);
    return sorted.slice(0, limit);
  }

  const { getTable, hasAnyEmbeddings, countRepos } = await import('./storage.js');
  const table = await getTable();
  const count = await table.countRows();

  if (count === 0) return [];

  const filteredCount = hasStructuredFilters ? await countRepos(options) : count;
  if (filteredCount === 0) return [];

  const hasEmbeddings = await hasAnyEmbeddings(count);
  const initialCandidateLimit = Math.min(filteredCount, Math.max(limit * 5, 50));
  const shouldProgressivelyExpand = hasStructuredFilters && sort === 'relevance';
  const initialCandidateLimitForMode = sort === 'relevance' ? initialCandidateLimit : filteredCount;

  const finalizeResults = (repos: Repo[]): Repo[] => {
    const sorted = sortRepos(repos, sort, order);
    return sorted.slice(0, limit);
  };

  let fetchCandidates: (candidateLimit: number) => Promise<Repo[]>;

  if (hasEmbeddings) {
    const { generateEmbedding } = await import('./embeddings.js');
    const vector = await generateEmbedding(trimmed);
    fetchCandidates = async (candidateLimit: number) => {
      const vectorLimit = sort === 'relevance' ? candidateLimit : initialCandidateLimit;
      const vectorFilters = sort === 'relevance'
        ? options
        : { ...options, maxDistance: NON_RELEVANCE_MAX_VECTOR_DISTANCE };
      const [vectorResults, ftsResults] = await Promise.all([
        searchVector(vector, vectorLimit, vectorFilters),
        searchFTS(trimmed, candidateLimit, options),
      ]);
      if (sort === 'relevance') return reciprocalRankFusion([vectorResults, ftsResults]);
      return dedup([...vectorResults, ...ftsResults]);
    };
  } else {
    fetchCandidates = async (candidateLimit: number) => searchFTS(trimmed, candidateLimit, options);
  }

  let candidateLimit = initialCandidateLimitForMode;

  while (true) {
    const results = await fetchCandidates(candidateLimit);
    const finalResults = finalizeResults(results);

    if (!shouldProgressivelyExpand || finalResults.length >= limit || candidateLimit >= filteredCount) {
      return finalResults;
    }

    candidateLimit = Math.min(filteredCount, candidateLimit * 2);
  }
}
