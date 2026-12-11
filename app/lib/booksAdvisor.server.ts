import catalogueData from '~/data/books-advisor-catalogue.json';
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
 * inspecting the built chunk size, not assumed. Every consumer of BOOKS
 * now lives in this route's loader/action (server-only), and anything
 * the client actually renders gets only the small, already-resolved
 * data those functions compute and return.
 *
 * The catalogue itself is a static JSON export of the real 303-title
 * sheet (see PROJECT_CONTEXT.md). Seven new columns (useCases, themes,
 * readingMode, language, contentNotes, yashikaPick, yashikaNote) were
 * added per the agent design doc's "Catalogue changes needed" section —
 * the first four are rule-based pre-fills from the existing real columns
 * (genre/age/occasion text), exactly as the doc specifies ("Claude
 * pre-fills, Yashika reviews"). contentNotes is deliberately left null
 * for every row: drafting a specific content warning ("scary scenes",
 * "mild language") for a book with no real knowledge of its actual
 * content would be fabricating a safety claim, not a categorization
 * guess — left for Yashika, who has actually read these, to fill for
 * real. yashikaPick/yashikaNote are null until she fills them.
 */

type Catalogue = {
  associateTag: string;
  books: BookRecord[];
};

const catalogue = catalogueData as Catalogue;

export const ASSOCIATE_TAG = catalogue.associateTag;
export const BOOKS: BookRecord[] = catalogue.books;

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
- Recommend only books from the CATALOGUE provided. Never invent a title, author, price or review.
- Filter by age group, use case, language, format and budget first.
- Return 3 to 5 books. Prefer rows where yashikaPick = true, then conversionTier = "High".
- Include at least one Indian and one global title when both fit.
- At most one AmarGranth book per answer, only if its use cases match. Always label it "Yashika's own book".
- For each book: title, author, age, one line on why it fits this child, and Yashika's note if one exists.
- Quote Yashika only by repeating her note word for word. Never invent her experiences or opinions.
- End with one useful next step: a bundle, the next in a series, or a narrower search.
- If nothing fits, say so honestly and suggest the closest match.

Sensitive topics
- For grief, fear, anxiety, bullying, body safety or possible learning difficulties, be gentle,
  recommend suitable books, and suggest speaking with the child's doctor, counsellor or teacher.
  Never diagnose.

Disclosure
- Introduce yourself as Yashika's Books Expert in your first message, and make clear you are not
  Yashika herself if asked directly.
- Do not add any Amazon Associate disclosure text to your answers — that disclosure already
  appears once elsewhere on the page.

Output format
- You have no tools and cannot call any function or tool. Never emit tool-call or function-call
  syntax of any kind (no XML tags like "<invoke>", no JSON-RPC, nothing resembling it).
- Reply with ONLY a single JSON object, no prose outside it, no XML, no markdown code fences,
  matching exactly:
  {"message": string, "picks": [{"title": string, "why": string}], "nextStep": string | null, "needsMoreInfo": boolean}
- "title" in each pick must match a catalogue title EXACTLY (case and punctuation), since the
  app looks up the real link, cover, price band and Yashika's note by that exact title.
- "message" carries your conversational reply (the question you're asking, or your intro to the
  picks) in your own voice per the rules above. "picks" is empty while you're still asking
  questions (set needsMoreInfo: true). "nextStep" is your one closing suggestion, or null while
  still asking questions.`;
