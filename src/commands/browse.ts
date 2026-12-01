import { generateEmbedding, isEmbeddingModelCached } from '../lib/embeddings.js';
import { staleSyncHint } from '../lib/format.js';
import { hybridSearch } from '../lib/search.js';
import { getMeta } from '../lib/config.js';
import { hasAnyEmbeddings, listRepos } from '../lib/storage.js';
import { copyToClipboard, openUrl } from '../lib/system.js';
import { SPINNER_FRAMES } from '../lib/term.js';
import { openScreen } from '../tui/screen.js';
import {
  applySemanticResults,
  handleKey,
  initialState,
  parseBrowseQuery,
  scrollIntoView,
  setQuery,
  type BrowseState,
} from '../tui/state.js';
import { listHeight, renderFrame } from '../tui/view.js';

// Typing pauses this long before the slower semantic search replaces keyword matches.
const SEMANTIC_DELAY_MS = 250;
const SEMANTIC_LIMIT = 50;
const MESSAGE_MS = 2500;

export async function runBrowse(initialQuery = ''): Promise<void> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error('`starepo browse` needs an interactive terminal; use `starepo search` (or `--json`) in scripts.');
  }

  const all = await listRepos();
  if (all.length === 0) {
    throw new Error('No stars synced yet. Run `starepo sync` to fetch them, or `starepo --help` for all commands.');
  }
  let semanticAvailable = isEmbeddingModelCached() && await hasAnyEmbeddings(all.length);

  let state: BrowseState = setQuery(initialState(all), initialQuery);
  let modelLoading = semanticAvailable;
  let closed = false;
  let spin = 0;
  const screen = openScreen();

  const draw = () => {
    if (closed) return;
    state = scrollIntoView(state, listHeight(screen.width, screen.height));
    screen.render(renderFrame(state, {
      width: screen.width,
      height: screen.height,
      spinner: SPINNER_FRAMES[spin % SPINNER_FRAMES.length],
      semanticAvailable,
      modelLoading,
    }));
  };

  await new Promise<void>((resolve) => {
    let searchTimer: NodeJS.Timeout | undefined;
    let messageTimer: NodeJS.Timeout | undefined;
    const spinner = setInterval(() => {
      if (closed || (!state.searching && !modelLoading)) return;
      spin++;
      draw();
    }, 80);

    const flash = (message: string, ms = MESSAGE_MS) => {
      if (closed) return;
      state = { ...state, message };
      draw();
      clearTimeout(messageTimer);
      messageTimer = setTimeout(() => {
        if (closed) return;
        state = { ...state, message: null };
        draw();
      }, ms);
    };

    const scheduleSearch = () => {
      clearTimeout(searchTimer);
      const parsed = parseBrowseQuery(state.query);
      if (!semanticAvailable || !parsed.text) return;
      searchTimer = setTimeout(async () => {
        if (closed) return;
        const query = state.query;
        const { text, language, topic } = parseBrowseQuery(query);
        if (!text) return;
        state = { ...state, searching: true };
        draw();
        try {
          const results = await hybridSearch(text, SEMANTIC_LIMIT, { language, topic });
          if (closed) return;
          state = applySemanticResults(state, query, results);
          draw();
        } catch {
          if (closed) return;
          if (query === state.query) {
            state = { ...state, searching: false };
            flash('Semantic search failed; showing keyword matches');
          }
        }
      }, SEMANTIC_DELAY_MS);
    };

    const finish = () => {
      if (closed) return;
      closed = true;
      clearInterval(spinner);
      clearTimeout(searchTimer);
      clearTimeout(messageTimer);
      screen.close();
      resolve();
    };

    screen.onResize(draw);
    screen.onKey((text, key) => {
      const pageSize = listHeight(screen.width, screen.height);
      const result = handleKey(state, text, key, pageSize);
      state = result.state;
      const repo = state.results[state.selected];

      switch (result.effect) {
        case 'quit':
          finish();
          return;
        case 'search':
          scheduleSearch();
          break;
        case 'open':
          if (repo) {
            void openUrl(repo.html_url).then((ok) => flash(ok ? `Opened ${repo.full_name}` : 'Could not launch a browser'));
          }
          break;
        case 'copy':
          if (repo) {
            void copyToClipboard(repo.html_url).then((ok) => flash(ok ? `Copied ${repo.html_url}` : 'No clipboard available'));
          }
          break;
      }
      draw();
    });

    draw();
    const stale = staleSyncHint(getMeta('last_sync'));
    if (stale) flash(stale, 5000);
    scheduleSearch();

    if (semanticAvailable) {
      // Load the model up front so the first semantic search doesn't stall.
      generateEmbedding('warm up')
        .catch(() => {
          semanticAvailable = false;
          flash('Embedding model failed to load; keyword search only');
        })
        .finally(() => {
          modelLoading = false;
          draw();
        });
    }
  });
}
