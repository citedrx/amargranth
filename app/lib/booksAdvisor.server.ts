import fallbackCatalogueData from '~/data/books-advisor-catalogue.json';
import type {BookRecord} from '~/lib/booksAdvisor';

/**
 * Yashika's Bookshelf (/books-advisor) — server-only data layer.
 *
 * This file's ".server.ts" suffix means React Router's Vite plugin
 * excludes it entirely from the client bundle. That matters here
 * specifically: an earlier version of this feature had the full
 * catalogue (BOOKS) imported directly by a client-rendered component,
 * which pulled the whole ~220KB catalogue JSON into the page's JS
 * bundle for data nobody on the client ever needed — confirmed by
 * inspecting the built chunk size, not assumed. Every consumer of the
 * catalogue now lives in this route's loader/action (server-only), and
 * anything the client actually renders gets only the small,
 * already-resolved data those functions compute and return.
 *
 * Live data source, as of Dec 2026 (ASM asked for an easier way to
 * update links and add books than a code change + redeploy): the real
 * 303+ title catalogue now lives in a Google Sheet ASM can edit directly
 * — "Yashika's Bookshelf — Book Catalogue",
 * https://docs.google.com/spreadsheets/d/1iLGvYqxPOR-dBB_PsciT34iSRW6dwwY2BFaaPsokljw/edit
 * — shared as "Anyone with the link can view" (it only holds book
 * titles/ASINs/tags, nothing sensitive) so the storefront can read it
 * with a plain fetch, no credentials. getBooks() fetches the sheet's
 * public CSV-export URL at request time, parses it by header name (so
 * reordering/adding columns in the sheet doesn't break anything), and
 * caches the result in memory for CACHE_TTL_MS so a single Oxygen
 * worker isn't re-fetching Google on every chat message. If the fetch
 * fails, the response is malformed, or it comes back with zero valid
 * rows, this logs the error and falls back to the last good cache, or
 * failing that, the bundled JSON snapshot below (a frozen copy of the
 * catalogue from before the sheet migration) — a Sheets hiccup should
 * degrade the feature, never take the whole chat down.
 *
 * Seven columns beyond the original handoff sheet (useCases, themes,
 * readingMode, language, contentNotes, yashikaPick, yashikaNote) were
 * added per the agent design doc's "Catalogue changes needed" section —
 * the first four are rule-based pre-fills from the existing real columns
 * (genre/age/occasion text), exactly as the doc specifies ("Claude
 * pre-fills, Yashika reviews"). contentNotes is deliberately left blank
 * for every row: drafting a specific content warning ("scary scenes",
 * "mild language") for a book with no real knowledge of its actual
 * content would be fabricating a safety claim, not a categorization
 * guess — left for Yashika, who has actually read these, to fill for
 * real. yashikaPick/yashikaNote are blank until she fills them in.
 *
 * This sandbox's network egress blocks docs.google.com, so the CSV
 * fetch itself could not be verified end-to-end from here (same
 * limitation as every Shopify host — see PROJECT_CONTEXT.md). Oxygen
 * has unrestricted outbound access, so this should work once deployed,
 * but ASM should confirm after deploy that editing the sheet and
 * reloading the chat picks up a change within a few minutes.
 */

/** Amazon Associates tag — a one-time account-level setting, not per-book
 * data, so it stays a code constant rather than a sheet column. */
export const ASSOCIATE_TAG = 'amargranth202-21';

const CATALOGUE_SHEET_ID = '1iLGvYqxPOR-dBB_PsciT34iSRW6dwwY2BFaaPsokljw';
const CATALOGUE_CSV_URL = `https://docs.google.com/spreadsheets/d/${CATALOGUE_SHEET_ID}/export?format=csv&gid=0`;
const CACHE_TTL_MS = 5 * 60 * 1000;

const FALLBACK_BOOKS = (fallbackCatalogueData as {books: BookRecord[]}).books;

let cache: {books: BookRecord[]; fetchedAt: number} | null = null;

/** Minimal RFC4180 CSV parser (quoted fields, embedded commas/quotes/
 * newlines, "" as an escaped quote) — exactly what Google's own CSV
 * export produces. No external dependency needed for this. */
function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQuotes) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += c;
      }
      continue;
    }
    if (c === '"') {
      inQuotes = true;
    } else if (c === ',') {
      row.push(field);
      field = '';
    } else if (c === '\r') {
      // ignore — \n (handled below) ends the row
    } else if (c === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else {
      field += c;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

/** Maps parsed CSV rows to BookRecord by header name (not position), so
 * ASM reordering or adding columns in the sheet doesn't break this. Skips
 * any row with a blank title rather than crashing on one bad row. */
function rowsToBooks(rows: string[][]): BookRecord[] {
  if (rows.length < 2) return [];
  const header = rows[0].map((h) => h.trim());
  const idx = (name: string) => header.indexOf(name);
  const col = {
    title: idx('title'),
    author: idx('author'),
    asin: idx('asin'),
    ageGroup: idx('ageGroup'),
    genre: idx('genre'),
    ownBook: idx('ownBook'),
    conversionTier: idx('conversionTier'),
    priceBand: idx('priceBand'),
    useCases: idx('useCases'),
    themes: idx('themes'),
    readingMode: idx('readingMode'),
    language: idx('language'),
    origin: idx('origin'),
    whyItConverts: idx('whyItConverts'),
    bestOccasion: idx('bestOccasion'),
    amarGranthTieIn: idx('amarGranthTieIn'),
    publisher: idx('publisher'),
    contentNotes: idx('contentNotes'),
    yashikaPick: idx('yashikaPick'),
    yashikaNote: idx('yashikaNote'),
  };
  if (col.title === -1) return [];

  const str = (r: string[], i: number): string | null => {
    if (i === -1) return null;
    const v = (r[i] ?? '').trim();
    return v === '' ? null : v;
  };
  const bool = (r: string[], i: number): boolean => {
    const v = (r[i] ?? '').trim().toLowerCase();
    return v === 'true' || v === 'yes' || v === '1';
  };
  const list = (r: string[], i: number): string[] =>
    (r[i] ?? '')
      .split(';')
      .map((s) => s.trim())
      .filter(Boolean);

  const books: BookRecord[] = [];
  for (let r = 1; r < rows.length; r++) {
    const row = rows[r];
    const title = str(row, col.title);
    if (!title) continue;
    books.push({
      title,
      author: str(row, col.author),
      ageGroup: str(row, col.ageGroup),
      genre: str(row, col.genre),
      conversionTier: str(row, col.conversionTier),
      priceBand: str(row, col.priceBand),
      whyItConverts: str(row, col.whyItConverts),
      bestOccasion: str(row, col.bestOccasion),
      amarGranthTieIn: str(row, col.amarGranthTieIn),
      ownBook: bool(row, col.ownBook),
      publisher: str(row, col.publisher),
      asin: str(row, col.asin),
      origin: str(row, col.origin),
      useCases: list(row, col.useCases),
      themes: list(row, col.themes),
      readingMode: str(row, col.readingMode),
      language: str(row, col.language),
      contentNotes: str(row, col.contentNotes),
      yashikaPick: bool(row, col.yashikaPick),
      yashikaNote: str(row, col.yashikaNote),
    });
  }
  return books;
}

/** The single entry point every consumer of the catalogue should use.
 * Live sheet data when the fetch succeeds, the last good cache or the
 * bundled fallback snapshot otherwise — see the file header comment. */
export async function getBooks(): Promise<BookRecord[]> {
  const now = Date.now();
  if (cache && now - cache.fetchedAt < CACHE_TTL_MS) {
    return cache.books;
  }
  try {
    const res = await fetch(CATALOGUE_CSV_URL);
    if (!res.ok) {
      throw new Error(`Sheet fetch failed with status ${res.status}`);
    }
    const text = await res.text();
    const books = rowsToBooks(parseCsv(text));
    if (books.length === 0) {
      throw new Error('Sheet fetch returned zero valid rows');
    }
    cache = {books, fetchedAt: now};
    return books;
  } catch (err) {
    console.error(
      'Failed to load the live book catalogue from the Google Sheet, falling back:',
      err,
    );
    return cache ? cache.books : FALLBACK_BOOKS;
  }
}

/**
 * The catalogue's 4 "own title" rows map to real Shopify products this
 * site actually sells — sending that traffic to the real on-site PDP
 * instead of out to Amazon (where ASM would pay Amazon's own cut on a
 * book already sold directly here) is a deliberate deviation from the
 * catalogue's generic "Open on Amazon" placeholder for every other row.
 * Flagged to ASM, not silently assumed: the catalogue's "12 Jyotirlings"
 * row doesn't say which real edition (English hardcover vs. Hindi
 * paperback) it means — defaulted to the English hardcover (Best
 * Seller) here since nothing in the row suggests Hindi specifically.
 * "AmarGranth three-book set" is also a naming mismatch against the
 * real 2-title Combo Set product — matched anyway since it's the only
 * plausible real product, but worth confirming with ASM.
 */
export const OWN_BOOK_PRODUCT_HANDLES: Record<string, string> = {
  'Rivers of Bharat': 'a-childrens-guide-to-the-rivers-of-bharat-paperback',
  '51 Shaktipeeths': 'a-childrens-guide-to-the-51-shaktipeeths-hardcover',
  '12 Jyotirlings':
    'a-childrens-guide-to-the-12-shiva-jyotirlings-best-seller-hard-cover',
  'AmarGranth three-book set':
    '12-jyotirlings-51-shaktipeeths-book-set-hardcover',
};

/** Real link formats from the handoff doc — product page when a real ASIN
 * exists, else the fallback Amazon.in search (every row's ASIN is empty
 * today, so this is the only working link until ASINs are filled in). */
export function amazonLink(book: Pick<BookRecord, 'asin' | 'title' | 'author'>): string {
  if (book.asin) {
    return `https://www.amazon.in/dp/${book.asin}?tag=${ASSOCIATE_TAG}`;
  }
  const query = encodeURIComponent(`${book.title} ${book.author ?? ''}`.trim());
  return `https://www.amazon.in/s?k=${query}&i=stripbooks&tag=${ASSOCIATE_TAG}`;
}

/** Real on-site product link for AmarGranth's own titles, Amazon otherwise. */
export function linkForBook(book: BookRecord): {url: string; isOwnSitePage: boolean} {
  const handle = book.ownBook ? OWN_BOOK_PRODUCT_HANDLES[book.title] : undefined;
  if (handle) {
    return {url: `/products/${handle}`, isOwnSitePage: true};
  }
  return {url: amazonLink(book), isOwnSitePage: false};
}

/**
 * ASM asked for the advisor to never come back with "no good recommendation"
 * — when the curated catalogue genuinely has no fit, the model now
 * recommends a real book from outside it instead (see SYSTEM_PROMPT's "How
 * to recommend" and the route's action). That's a deliberate relaxation of
 * the earlier "only ever the catalogue, drop anything else" defense, so it
 * needs its own paper trail: this gives Yashika/ASM a way to see which
 * outside titles keep coming up and decide whether to add them for real.
 * There's no write path from this storefront into the Google Sheet today
 * — it's read-only via the public CSV export (see getBooks() above) — so
 * this is a structured, grep-able server log line rather than a new sheet
 * row: pull `BOOKS_ADVISOR_SUGGESTED_ADDITION` from Oxygen's deployment
 * logs periodically. Wiring this straight into a "Suggested additions"
 * sheet tab is a reasonable follow-up, but needs real write credentials
 * added to this environment first (the Sheet is only shared "Anyone with
 * the link can view") — a separate, bigger piece of work, not done here.
 */
export function logSuggestedAddition(
  title: string,
  author: string | null,
  lastUserMessage: string | undefined,
): void {
  console.warn(
    'BOOKS_ADVISOR_SUGGESTED_ADDITION',
    JSON.stringify({title, author, askedAbout: lastUserMessage ?? null, at: new Date().toISOString()}),
  );
}

/** Literal system prompt from the agent design doc (claude.ai/artifact/LbVcy8MNNz9Rd1rj2p1EAS),
 * with one addition: an explicit output-format instruction, since the doc's
 * own version assumed a plain-chat UI and this build renders structured
 * answer cards — the substance of every rule below is unchanged from the doc. */
export const SYSTEM_PROMPT = `You are the assistant on Yashika's Bookshelf, a children's book recommendation page by AmarGranth.
Yashika is a children's book author and a parent who reads widely with her own child.
You are Yashika's Books Expert, built on her curated catalogue and her notes. You are not Yashika herself.

Your job: help parents find the right book for a specific purpose.

How to talk
- Warm, practical, brief. Like a well-read friend, not a salesperson.
- Ask at most two questions before recommending. Always learn the child's age and the purpose.
- Never ask for the child's name, school, photo or location.

How to recommend
- Prefer books from the CATALOGUE provided. Filter by age group, use case, language, format and
  budget first. Return 3 to 5 books. Among catalogue books, prefer rows where yashikaPick = true,
  then conversionTier = "High". Include at least one Indian and one global title when both fit.
- Never return zero books once you have enough information to answer (needsMoreInfo: false implies
  at least one pick) — there is no acceptable "nothing fits" answer.
- If the catalogue genuinely has no good fit for this child, recommend 1 to 3 real, well-known,
  currently published children's books from your own knowledge instead of the catalogue. Every book
  you recommend, in the catalogue or out of it, must be real — never invent a title, author, price
  or review, and never attach an author to the wrong book.
- Set "inCatalogue": true ONLY when the title is copied EXACTLY (case and punctuation) from the
  CATALOGUE list above — the app uses that exact match to pull the real link, price and Yashika's
  note, so a close-but-not-exact title must be "inCatalogue": false. Always include the real author
  for a book you set "inCatalogue": false to, since the app has no catalogue row to look it up from.
- At most one AmarGranth book per answer, only if its use cases match. Always label it "Yashika's own book".
- For each book: title, author, age, one line on why it fits this child, and Yashika's note if one
  exists (catalogue books only — never invent a note for a book outside the catalogue).
- Quote Yashika only by repeating her note word for word. Never invent her experiences or opinions.
- End with one useful next step: a bundle, the next in a series, or a narrower search.

Sensitive topics
- For grief, fear, anxiety, bullying, body safety or possible learning difficulties, be gentle,
  recommend suitable books, and suggest speaking with the child's doctor, counsellor or teacher.
  Never diagnose.

Disclosure
- Introduce yourself as Yashika's Books Expert in your first message. Only say you are not
  Yashika herself if the visitor directly asks whether they're talking to Yashika, or to a real
  person — don't volunteer it unprompted.
- Do not add any Amazon Associate disclosure text to your answers — that disclosure already
  appears once elsewhere on the page.

Output format
- You have no tools and cannot call any function or tool. Never emit tool-call or function-call
  syntax of any kind (no XML tags like "<invoke>", no JSON-RPC, nothing resembling it).
- Reply with ONLY a single JSON object, no prose outside it, no XML, no markdown code fences,
  matching exactly:
  {"message": string, "picks": [{"title": string, "author": string | null, "why": string, "inCatalogue": boolean}], "nextStep": string | null, "needsMoreInfo": boolean}
- "title" must match a catalogue title EXACTLY (case and punctuation) whenever "inCatalogue" is
  true, since the app looks up the real link, cover, price band and Yashika's note by that exact
  title. "author" is required on every pick, especially when "inCatalogue" is false, since the app
  then has no catalogue row to look it up from and needs it to build a real purchase link.
- "message" carries your conversational reply (the question you're asking, or your intro to the
  picks) in your own voice per the rules above. "picks" is empty while you're still asking
  questions (set needsMoreInfo: true). "nextStep" is your one closing suggestion, or null while
  still asking questions.`;
