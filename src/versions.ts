const CACHE_MS = 60 * 60_000;

interface TagPage {
  results?: { name?: string }[];
}

let cached: { image: string; at: number; tags: string[] } | null = null;

/** The builds on Docker Hub, newest first. Their tags are dates: 20261112. */
export async function listVersions(image: string): Promise<string[]> {
  if (cached?.image === image && Date.now() - cached.at < CACHE_MS) {
    return cached.tags;
  }

  const response = await fetch(
    `https://hub.docker.com/v2/repositories/${image}/tags?page_size=100`,
    { signal: AbortSignal.timeout(10_000) }
  );
  if (!response.ok) throw new Error(`Docker Hub: HTTP ${response.status}`);
  const { results = [] } = (await response.json()) as TagPage;

  const tags = results
    .map(({ name }) => name ?? '')
    .filter(name => /^\d{8}$/.test(name))
    .sort()
    .reverse();
  cached = { image, at: Date.now(), tags };
  return tags;
}
