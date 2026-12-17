import {useState, useRef, useEffect, useId} from 'react';
import {useFetcher, useLoaderData, data} from 'react-router';
import type {Route} from './+types/books-advisor';
import {canonicalLink, socialMetaTags} from '~/lib/seo';
import {USE_CASE_CHIPS} from '~/lib/booksAdvisor';
import {
  getBooks,
  SYSTEM_PROMPT,
  linkForBook,
  amazonLink,
  logSuggestedAddition,
} from '~/lib/booksAdvisor.server';
import {logAdvisorEvent, validChatId} from '~/lib/booksAdvisorLog.server';
import type {BookRecord} from '~/lib/booksAdvisor';
import yashikaPhoto from '~/assets/yashika-photo.jpeg';

/**
 * Shortlist computation reads the full ~300-title catalogue, so it has to
 * stay in the loader (server-only) rather than inside a client-rendered
 * component — the earlier version had YashikaShortlists import BOOKS
 * directly, which pulled the entire ~220KB catalogue JSON into the
 * client JS bundle (confirmed via the built chunk size) for data that
 * only ever needed to render a handful of titles. The loader below
 * returns just the small, already-filtered shortlist data instead.
 */
const SHORTLIST_USE_CASES = [
  'Gifting',
  'Learning to read',
  'Building a reading habit',
  'Culture and roots',
] as const;

type ShortlistEntry = {
  title: string;
  ageGroup: string | null;
  url: string;
  isOwnSitePage: boolean;
};

export async function loader(): Promise<{
  shortlists: Array<{useCase: string; books: ShortlistEntry[]}>;
}> {
  const tierRank = (t: string | null) =>
    t === 'High' ? 0 : t === 'Own title' ? 1 : 2;
  const allBooks = await getBooks();
  const shortlists = SHORTLIST_USE_CASES.map((useCase) => {
    const books = allBooks.filter((b) => b.useCases.includes(useCase))
      .sort((a, b) => {
        if (a.yashikaPick !== b.yashikaPick) return a.yashikaPick ? -1 : 1;
        return tierRank(a.conversionTier) - tierRank(b.conversionTier);
      })
      .slice(0, 4)
      .map((book) => {
        const {url, isOwnSitePage} = linkForBook(book);
        return {title: book.title, ageGroup: book.ageGroup, url, isOwnSitePage};
      });
    return {useCase, books};
  }).filter((group) => group.books.length > 0);
  return {shortlists};
}

/**
 * Yashika's Bookshelf — a chat-based book recommendation page, per the
 * agent design doc (claude.ai/artifact/LbVcy8MNNz9Rd1rj2p1EAS, read in
 * full before building this — see PROJECT_CONTEXT.md). Page layout
 * follows the doc's exact top-to-bottom order: Hero, chat with use-case
 * chips, answer cards, Yashika's shortlists, About, disclosures.
 *
 * Children's privacy (doc's explicit rule): the agent asks only age and
 * interests, never name/school/photo. Since Dec 2026, at ASM's request,
 * each turn and its picks are saved for the funnel tracker (see
 * booksAdvisorLog.server.ts), with emails and phone numbers removed, and
 * the page says so beside the chat box.
 */

export const meta: Route.MetaFunction = () => {
  const title = "Yashika's Bookshelf | Amar Granth";
  const description =
    "Tell us what your child needs, and get book picks curated by Yashika — a children's book author and parent — from a hand-picked catalogue.";
  return [
    {title},
    {name: 'description', content: description},
    canonicalLink('/books-advisor'),
    ...socialMetaTags({title, description, path: '/books-advisor'}),
  ];
};

type ChatMessage = {role: 'user' | 'assistant'; content: string};
/**
 * `displayText` is what renders in the chat bubble. `apiContent` is what gets
 * sent back to the model as this turn's conversation history on the next
 * message — for a user turn they're the same text, but for an assistant turn
 * `apiContent` is the raw JSON reply (see ChatActionResponse.rawReply), never
 * the human-readable `displayText`. Conflating the two was the real cause of
 * the chat reliably breaking its own JSON output format on the second
 * message — see rawReply's comment for the full explanation.
 */
type DisplayMessage = {id: string; role: 'user' | 'assistant'; displayText: string; apiContent: string};
let messageIdCounter = 0;
function nextMessageId() {
  messageIdCounter += 1;
  return `m${messageIdCounter}`;
}
/** Already resolved server-side (title match + real link) — the client
 * never needs the full BookRecord or any catalogue-dependent helper.
 * `inCatalogue: false` means Yashika's curated catalogue had no good fit
 * and the model recommended a real book from outside it instead — the app
 * never returns zero picks rather than silently dropping those (see
 * booksAdvisor.server.ts's logSuggestedAddition for why). */
type ResolvedPick = {
  title: string;
  author: string | null;
  ownBook: boolean;
  yashikaNote: string | null;
  why: string;
  url: string;
  isOwnSitePage: boolean;
  inCatalogue: boolean;
};
/** The exact 4 fields the model itself produces per pick (no server-added
 * url/ownBook/yashikaNote) — see rawReply below for why this shape, not
 * ResolvedPick, is what gets replayed back to the model as history. */
type ModelPick = {title: string; author: string | null; why: string; inCatalogue: boolean};
type ChatActionResponse = {
  message: string;
  picks: ResolvedPick[];
  nextStep: string | null;
  needsMoreInfo: boolean;
  /**
   * The exact JSON this turn's assistant reply amounts to, in the schema the
   * model itself was told to produce. The client stores THIS (not the
   * human-readable `message`) as this turn's conversation-history content to
   * send back on the next message. Real bug this fixes: the model is
   * instructed to reply with strict JSON only, but earlier builds stored just
   * `message` (the plain-English chat text) as the assistant's history entry
   * — so on the next turn, the model would see its own prior turn rendered as
   * plain prose, reasonably infer that's the expected format, and drop the
   * JSON contract itself (reproducibly breaking the SECOND message of every
   * chat, not the first — confirmed from a real transcript). Reconstructed
   * server-side from the final answer (not the model's raw completion text)
   * so it stays valid even on the error-fallback and safe-defaults paths
   * below, where the model's own text was invalid or empty.
   */
  rawReply: string;
};
type ChatActionError = {error: string};

export async function action({
  request,
  context,
}: Route.ActionArgs): Promise<ChatActionResponse | ReturnType<typeof data>> {
  const apiKey = context.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    return data(
      {error: 'The book advisor is not configured yet. Please try again later.'} satisfies ChatActionError,
      {status: 503},
    );
  }

  const body = (await request.json()) as {
    messages: ChatMessage[];
    chatId?: string;
    source?: string;
  };
  const messages = body.messages ?? [];
  if (messages.length === 0) {
    return data({error: 'No message provided.'} satisfies ChatActionError, {
      status: 400,
    });
  }

  const chatId = validChatId(body.chatId);
  const saveTurn = (reply: string, shown: ResolvedPick[]) => {
    if (!chatId) return;
    context.waitUntil?.(
      logAdvisorEvent(context.env, {
        kind: 'turn',
        chatId,
        turn: messages.filter((m) => m.role === 'user').length,
        source: String(body.source ?? '').slice(0, 100),
        message: messages[messages.length - 1]?.content ?? '',
        reply,
        picks: shown.map(({title, author, ownBook, inCatalogue}) => ({
          title,
          author,
          ownBook,
          inCatalogue,
        })),
      }),
    );
  };

  const allBooks = await getBooks();

  // Slim projection: the fields the model actually needs to recommend,
  // dropping fields that only matter for the storefront's own rendering
  // (asin/publisher/priceBand are used after the model answers, not by
  // the model itself) to keep the context window reasonable.
  const catalogueForModel = allBooks.map((b) => ({
    title: b.title,
    author: b.author,
    ageGroup: b.ageGroup,
    genre: b.genre,
    conversionTier: b.conversionTier,
    origin: b.origin,
    ownBook: b.ownBook,
    useCases: b.useCases,
    themes: b.themes,
    readingMode: b.readingMode,
    language: b.language,
    yashikaPick: b.yashikaPick,
    yashikaNote: b.yashikaNote,
  }));

  const anthropicResponse = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify({
      model: 'claude-sonnet-5-5',
      max_tokens: 1536,
      system: `${SYSTEM_PROMPT}\n\nCATALOGUE (JSON array, ${catalogueForModel.length} books):\n${JSON.stringify(catalogueForModel)}`,
      messages: messages.map((m) => ({role: m.role, content: m.content})),
    }),
  });

  if (!anthropicResponse.ok) {
    const errText = await anthropicResponse.text();
    console.error('Anthropic API error:', anthropicResponse.status, errText);
    saveTurn('[error: no answer]', []);
    return data(
      {error: "Something went wrong finding picks for you. Please try again."} satisfies ChatActionError,
      {status: 502},
    );
  }

  const result = (await anthropicResponse.json()) as {
    content: Array<{type: string; text?: string}>;
  };
  const text = result.content.find((c) => c.type === 'text')?.text ?? '';

  let parsed: {
    message: string;
    picks: Array<{title: string; author: string | null; why: string; inCatalogue: boolean}>;
    nextStep: string | null;
    needsMoreInfo: boolean;
  };
  try {
    parsed = JSON.parse(text) as typeof parsed;
  } catch {
    // The model didn't return valid JSON — never surface its raw text to a
    // customer (it can contain hallucinated tool-call-style markup, e.g.
    // literal "<invoke>" tags, which is not something to show on a live
    // page). Log it server-side for debugging and show a clean message
    // instead, same principle as root.tsx's ErrorBoundary not leaking raw
    // internal error text.
    console.error('Model did not return valid JSON:', text);
    saveTurn('[error: unreadable answer]', []);
    const fallbackMessage = "Sorry, I had trouble putting together an answer. Could you try asking again?";
    return {
      message: fallbackMessage,
      picks: [],
      nextStep: null,
      needsMoreInfo: true,
      rawReply: JSON.stringify({
        message: fallbackMessage,
        picks: [] as ModelPick[],
        nextStep: null,
        needsMoreInfo: true,
      }),
    };
  }

  function catalogueToPick(book: BookRecord, why: string): ResolvedPick {
    const {url, isOwnSitePage} = linkForBook(book);
    return {
      title: book.title,
      author: book.author,
      ownBook: book.ownBook,
      yashikaNote: book.yashikaNote,
      why,
      url,
      isOwnSitePage,
      inCatalogue: true,
    };
  }

  // Defense in depth beyond the prompt's own instruction, but no longer a
  // drop filter: a title that exactly matches a real catalogue row is
  // always trusted as a catalogue pick, whatever the model itself claimed
  // for "inCatalogue" — but a title that doesn't match is no longer
  // thrown away. ASM asked for the advisor to never come back with "no
  // good recommendation": when the catalogue has no fit, the model is
  // asked to recommend a real book from outside it instead, and this is
  // where that gets surfaced rather than silently dropped. Every such
  // pick gets logged (logSuggestedAddition) so Yashika/ASM can see which
  // outside titles keep coming up and add the real ones to the catalogue.
  const byTitle = new Map(allBooks.map((b) => [b.title, b]));
  const lastUserMessage = messages[messages.length - 1]?.content;
  const picks: ResolvedPick[] = parsed.picks
    .map((p) => {
      const book = byTitle.get(p.title);
      if (book) {
        return catalogueToPick(book, p.why);
      }

      const title = p.title?.trim();
      if (!title || title.length > 150) {
        console.warn('Model returned an unusable pick, dropping it:', p);
        return null;
      }
      logSuggestedAddition(title, p.author, lastUserMessage);
      return {
        title,
        author: p.author ?? null,
        ownBook: false,
        yashikaNote: null,
        why: p.why,
        url: amazonLink({asin: null, title, author: p.author ?? null}),
        isOwnSitePage: false,
        inCatalogue: false,
      } satisfies ResolvedPick;
    })
    .filter((p): p is ResolvedPick => p !== null);

  // Last-resort backstop: if the model said it was ready to answer
  // (needsMoreInfo: false) but every pick above still ended up unusable,
  // this is the one place a visitor could see a flat "no recommendations"
  // dead end — which is exactly what ASM asked this page to never show.
  // Fall back to a couple of broadly-safe real catalogue titles rather
  // than an empty answer.
  if (picks.length === 0 && !parsed.needsMoreInfo) {
    console.error(
      'Books advisor produced zero usable picks despite needsMoreInfo=false — using safe catalogue defaults.',
    );
    const tierRank = (t: string | null) => (t === 'High' ? 0 : t === 'Own title' ? 1 : 2);
    const fallbackBooks = [...allBooks]
      .sort((a, b) => {
        if (a.yashikaPick !== b.yashikaPick) return a.yashikaPick ? -1 : 1;
        return tierRank(a.conversionTier) - tierRank(b.conversionTier);
      })
      .slice(0, 2);
    picks.push(
      ...fallbackBooks.map((book) =>
        catalogueToPick(book, "One of Yashika's broadly-loved picks while we sort out a closer match."),
      ),
    );
  }

  saveTurn(parsed.message, picks);
  const modelPicks: ModelPick[] = picks.map((p) => ({
    title: p.title,
    author: p.author,
    why: p.why,
    inCatalogue: p.inCatalogue,
  }));
  return {
    message: parsed.message,
    picks,
    nextStep: parsed.nextStep,
    needsMoreInfo: parsed.needsMoreInfo,
    rawReply: JSON.stringify({
      message: parsed.message,
      picks: modelPicks,
      nextStep: parsed.nextStep,
      needsMoreInfo: parsed.needsMoreInfo,
    }),
  };
}

const AMAZON_ASSOCIATE_DISCLOSURE =
  'As an Amazon Associate, AmarGranth earns from qualifying purchases.';

/**
 * Fires once per chat session, the moment the visitor sends their first
 * message (chip click or typed) — this is the "chat start" signal for ad
 * optimization, called from sendMessage() below, not Hydrogen's built-in
 * cart/product AnalyticsEvent system (there's no event type for this and
 * the chat has nothing to do with the cart), so it talks to the pixels
 * directly, the same window.fbq/gtag globals MetaPixel.tsx/
 * GoogleAnalytics.tsx already declare and load site-wide from root.tsx.
 * Meta: 'Contact' is the standard event (confirmed unused elsewhere in
 * this codebase) whose own definition — "a contact between a customer
 * and your business" — is a clean fit for starting a chat, and it's
 * selectable directly as a campaign's optimization/conversion event in
 * Ads Manager with no separate custom-conversion setup. GA4 has no
 * standard event for a chat, so 'chat_start' is a plain custom event —
 * mark it as a key event in GA4 if importing it into Google Ads.
 */
function trackChatStart() {
  window.fbq?.('track', 'Contact');
  window.gtag?.('event', 'chat_start');
}

/** Where the visit came from: the campaign tags, else the referring site. */
function visitSource(): string {
  const params = new URLSearchParams(window.location.search);
  const tags = [params.get('utm_source'), params.get('utm_medium')].filter(Boolean);
  if (tags.length > 0) return tags.join(' / ');
  try {
    return document.referrer ? new URL(document.referrer).hostname : 'direct';
  } catch {
    return 'direct';
  }
}

/** A beacon, so the request survives the page being left for the book. */
function trackBookClick(click: {
  title: string;
  isOwnSitePage: boolean;
  place: 'chat' | 'shortlist';
  chatId?: string | null;
}) {
  const body = JSON.stringify({
    title: click.title,
    destination: click.isOwnSitePage ? 'own_site' : 'amazon',
    place: click.place,
    chatId: click.chatId ?? null,
  });
  navigator.sendBeacon?.(
    '/api/books-advisor-click',
    new Blob([body], {type: 'application/json'}),
  );
  window.gtag?.('event', 'advisor_book_click', {place: click.place});
}

export default function BooksAdvisor() {
  const {shortlists} = useLoaderData<typeof loader>();
  return (
    <div className="bg-base">
      <HeroAndChat />
      <YashikaShortlists shortlists={shortlists} />
      <AboutYashika />
      <DisclosureFooter />
    </div>
  );
}

function HeroAndChat() {
  const fetcher = useFetcher<ChatActionResponse | ChatActionError>();
  const [messages, setMessages] = useState<DisplayMessage[]>([]);
  const [input, setInput] = useState('');
  const [latestAnswer, setLatestAnswer] = useState<ChatActionResponse | null>(null);
  const chatIdRef = useRef<string | null>(null);
  const headingId = useId();
  const endRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    endRef.current?.scrollIntoView({behavior: 'smooth'});
  }, [messages, latestAnswer]);

  useEffect(() => {
    if (!fetcher.data) return;
    if ('error' in fetcher.data) {
      const errorMessage = fetcher.data.error;
      const apiContent = JSON.stringify({
        message: errorMessage,
        picks: [],
        nextStep: null,
        needsMoreInfo: true,
      });
      setMessages((prev) => [
        ...prev,
        {id: nextMessageId(), role: 'assistant', displayText: errorMessage, apiContent},
      ]);
      return;
    }
    const response = fetcher.data;
    setLatestAnswer(response);
    if (response.picks.length > 0) window.gtag?.('event', 'advisor_picks_shown');
    setMessages((prev) => [
      ...prev,
      {id: nextMessageId(), role: 'assistant', displayText: response.message, apiContent: response.rawReply},
    ]);
  }, [fetcher.data]);

  function resetChat() {
    setMessages([]);
    setInput('');
    setLatestAnswer(null);
  }

  function sendMessage(text: string) {
    if (!text.trim()) return;
    if (messages.length === 0) {
      trackChatStart();
      chatIdRef.current = crypto.randomUUID();
    }
    const nextMessages: DisplayMessage[] = [
      ...messages,
      {id: nextMessageId(), role: 'user', displayText: text, apiContent: text},
    ];
    setMessages(nextMessages);
    setInput('');
    void fetcher.submit(
      {
        messages: nextMessages.map(({role, apiContent}) => ({role, content: apiContent})),
        chatId: chatIdRef.current,
        source: visitSource(),
      },
      {method: 'post', action: '/books-advisor', encType: 'application/json'},
    );
  }

  const isLoading = fetcher.state !== 'idle';
  const hasStarted = messages.length > 0;

  return (
    <section className="px-5 md:px-12 lg:px-16 pt-14 md:pt-20 pb-10 max-w-3xl mx-auto">
      <div className="text-center mb-8">
        <p className="text-accent font-semibold text-body tracking-wide mb-3">
          Yashika&rsquo;s Bookshelf
        </p>
        <h1 className="text-ink mb-4">
          Tell me what your child needs, and I&rsquo;ll find the right book
        </h1>
        <div className="flex items-center justify-center gap-3 text-left max-w-md mx-auto">
          <img
            src={yashikaPhoto}
            alt="Yashika"
            className="w-14 h-14 rounded-pill shrink-0 object-cover object-[center_70%]"
          />
          <p className="text-ink-soft text-small leading-relaxed">
            Curated by Yashika, a children&rsquo;s book author and parent who
            reads these books with her own child.
            <br />
            <span className="font-semibold text-ink">
              Yashika&rsquo;s Books Expert, built on her picks and notes.
            </span>
          </p>
        </div>
      </div>

      {!hasStarted ? (
        <div className="flex flex-wrap justify-center gap-2 mb-6">
          {USE_CASE_CHIPS.map((chip) => (
            <button
              key={chip}
              type="button"
              onClick={() => sendMessage(chip)}
              className="h-11 px-4 rounded-pill border border-border bg-white text-small font-semibold text-ink hover:border-accent hover:text-accent transition-colors"
            >
              {chip}
            </button>
          ))}
        </div>
      ) : null}

      {hasStarted ? (
        <div className="flex justify-end mb-2">
          <button
            type="button"
            onClick={resetChat}
            className="min-h-11 inline-flex items-center px-2 text-small font-semibold text-ink-soft hover:text-accent transition-colors"
          >
            Start over
          </button>
        </div>
      ) : null}

      <div
        className="space-y-4 mb-4"
        role="log"
        aria-live="polite"
        aria-labelledby={headingId}
      >
        <h2 id={headingId} className="sr-only">
          Chat with Yashika&rsquo;s Bookshelf
        </h2>
        {messages.map((m) => (
          <div
            key={m.id}
            className={
              m.role === 'user'
                ? 'bg-accent text-white rounded-card px-4 py-3 ml-auto max-w-[80%] text-body'
                : 'bg-white border border-border rounded-card px-4 py-3 mr-auto max-w-[90%] text-body text-ink'
            }
          >
            {m.displayText}
          </div>
        ))}
        {isLoading ? (
          <div className="bg-white border border-border rounded-card px-4 py-3 mr-auto max-w-[90%] text-body text-ink-soft">
            Thinking…
          </div>
        ) : null}
        <div ref={endRef} />
      </div>

      {latestAnswer && latestAnswer.picks.length > 0 ? (
        <AnswerCards
          picks={latestAnswer.picks}
          nextStep={latestAnswer.nextStep}
          chatId={chatIdRef.current}
        />
      ) : null}

      <form
        onSubmit={(e) => {
          e.preventDefault();
          sendMessage(input);
        }}
        className="flex items-center gap-2 mt-4"
      >
        <input
          type="text"
          value={input}
          onChange={(e) => setInput(e.target.value)}
          placeholder="E.g. a gift for my 5-year-old's birthday"
          className="flex-1 h-11 px-4 rounded-pill border border-border bg-white text-body text-ink focus:outline-none focus:ring-2 focus:ring-accent"
        />
        <button
          type="submit"
          disabled={isLoading || !input.trim()}
          className="h-11 px-5 rounded-pill bg-accent hover:bg-accent-hover active:bg-accent-active disabled:opacity-50 text-white font-semibold text-small transition-colors shrink-0"
        >
          Ask
        </button>
      </form>
      <p className="text-micro text-ink-soft text-center mt-3">
        You&rsquo;re chatting with an AI assistant. We save chats to improve our
        picks, so please leave out names, schools and contact details.
      </p>
    </section>
  );
}

function AnswerCards({
  picks,
  nextStep,
  chatId,
}: {
  picks: ResolvedPick[];
  nextStep: string | null;
  chatId: string | null;
}) {
  return (
    <div className="space-y-3">
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        {picks.map((pick) => (
          <BookCard key={pick.title} pick={pick} chatId={chatId} />
        ))}
      </div>
      {nextStep ? (
        <p className="text-small text-ink-soft bg-tint-sand rounded-card px-4 py-3">
          {nextStep}
        </p>
      ) : null}
    </div>
  );
}

function BookCard({pick, chatId}: {pick: ResolvedPick; chatId: string | null}) {
  return (
    <div className="card p-4">
      <p className="text-h3 text-ink mb-1">{pick.title}</p>
      {pick.author ? (
        <p className="text-micro text-ink-soft mb-2">{pick.author}</p>
      ) : null}
      {pick.ownBook ? (
        <span className="inline-block bg-badge-status text-white text-micro font-semibold uppercase tracking-wide px-2 py-1 rounded-pill mb-2">
          Yashika&rsquo;s own book
        </span>
      ) : !pick.inCatalogue ? (
        <p className="text-micro text-ink-soft mb-2">
          Not yet one of Yashika&rsquo;s hand-picked titles — found by the Books Expert
        </p>
      ) : null}
      <p className="text-small text-ink mb-2">{pick.why}</p>
      {pick.yashikaNote ? (
        <p className="text-small text-ink-soft italic mb-2">
          &ldquo;{pick.yashikaNote}&rdquo; — Yashika
        </p>
      ) : null}
      <a
        href={pick.url}
        onClick={() => trackBookClick({...pick, place: 'chat', chatId})}
        target={pick.isOwnSitePage ? undefined : '_blank'}
        rel={pick.isOwnSitePage ? undefined : 'noopener noreferrer sponsored'}
        className="inline-block bg-accent hover:bg-accent-hover text-white font-semibold text-small px-4 h-11 leading-[44px] rounded-pill transition-colors"
      >
        {pick.isOwnSitePage ? 'View book' : 'See on Amazon'}
      </a>
    </div>
  );
}

/** Static per-use-case lists, pulled from the real enriched catalogue
 * (highest-tier titles first, Yashika's picks first where set) — not a
 * separate SEO route yet (the design doc's own plan has Yashika filling
 * her picks/notes "over time"; a dedicated SEO page per use case is worth
 * building once that curation is real, not before). The underlying
 * catalogue filtering happens in this route's loader, not here — see
 * that function's comment for why. */
function YashikaShortlists({
  shortlists,
}: {
  shortlists: Array<{useCase: string; books: ShortlistEntry[]}>;
}) {
  return (
    <section className="px-5 md:px-12 lg:px-16 py-10 max-w-5xl mx-auto border-t border-border">
      <h2 className="text-ink mb-6">Browse by what your child needs</h2>
      <div className="space-y-8">
        {shortlists.map(({useCase, books}) => (
          <div key={useCase}>
            <h3 className="text-ink mb-3">{useCase}</h3>
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
              {books.map((book) => (
                <a
                  key={book.title}
                  href={book.url}
                  onClick={() => trackBookClick({...book, place: 'shortlist'})}
                  target={book.isOwnSitePage ? undefined : '_blank'}
                  rel={book.isOwnSitePage ? undefined : 'noopener noreferrer sponsored'}
                  className="card p-3 block hover:scale-[1.02] transition-transform"
                >
                  <p className="text-small font-semibold text-ink line-clamp-2 min-h-[2.4em]">
                    {book.title}
                  </p>
                  <p className="text-micro text-ink-soft mt-1">{book.ageGroup}</p>
                </a>
              ))}
            </div>
          </div>
        ))}
      </div>
    </section>
  );
}

function AboutYashika() {
  return (
    <section className="px-5 md:px-12 lg:px-16 py-10 max-w-3xl mx-auto border-t border-border">
      <h2 className="text-ink mb-6">About Yashika</h2>
      <div className="card p-6 flex gap-5 items-start">
        <img
          src={yashikaPhoto}
          alt="Yashika, children's book author"
          className="w-24 sm:w-32 aspect-[3/4] rounded-card object-cover object-[center_65%] shrink-0"
        />
        <div className="space-y-3">
          <p className="text-body text-ink-soft leading-relaxed">
            Yashika is a children&rsquo;s book author published by Amar
            Granth, with over{' '}
            <span className="font-semibold text-ink">10,000 copies</span> of
            her own books sold to families across India.
          </p>
          <p className="text-body text-ink-soft leading-relaxed">
            She&rsquo;s also a parent first — she reads, buys, and explores
            books constantly for her own 5-year-old son. That&rsquo;s the
            lens behind every recommendation here: real picks from someone
            who lives this search for the right book, not a generic list.
          </p>
        </div>
      </div>
    </section>
  );
}

function DisclosureFooter() {
  return (
    <section className="px-5 md:px-12 lg:px-16 py-8 max-w-3xl mx-auto border-t border-border">
      <p className="text-micro text-ink-soft">{AMAZON_ASSOCIATE_DISCLOSURE}</p>
    </section>
  );
}
