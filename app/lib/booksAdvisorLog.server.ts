/**
 * Saves Yashika's Bookshelf chats, picks and book clicks so the funnel
 * tracker can show them. Each chat turn and each click is one Shopify
 * metaobject of type `book_advisor_event`: readable in Shopify admin and
 * through the Admin API, never through the Storefront API.
 *
 * Logging must never slow down or break the chat: callers pass these
 * promises to waitUntil(), every failure is caught and logged, and with no
 * credentials set nothing is sent.
 *
 * Auth is the client-credentials grant of an app installed on this store
 * with only the write_metaobjects scope.
 */
const EVENT_TYPE = 'book_advisor_event';
const API_VERSION = '2026-04';
const MAX_TEXT = 4000;

export type AdvisorPickLog = {
  title: string;
  author: string | null;
  ownBook: boolean;
  inCatalogue: boolean;
};

type AdvisorEvent =
  | {
      kind: 'turn';
      chatId: string;
      turn: number;
      source: string;
      message: string;
      reply: string;
      picks: AdvisorPickLog[];
    }
  | {
      kind: 'click';
      chatId: string | null;
      title: string;
      destination: 'amazon' | 'own_site';
      place: 'chat' | 'shortlist';
    };

const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

export function validChatId(value: unknown): string | null {
  return typeof value === 'string' && UUID.test(value) ? value : null;
}

/** Contact details have no use here, so they are removed before saving. */
export function redact(text: string): string {
  return text
    .slice(0, MAX_TEXT)
    .replace(/[^\s@]+@[^\s@]+\.[^\s@]+/g, '[email]')
    .replace(/\+?\d(?:[\s-]?\d){9,13}/g, '[phone]');
}

let cachedToken: {value: string; expiresAt: number} | null = null;

async function adminToken(env: Env): Promise<string> {
  if (cachedToken && cachedToken.expiresAt > Date.now() + 60_000) {
    return cachedToken.value;
  }
  const response = await fetch(
    `https://${env.PUBLIC_STORE_DOMAIN}/admin/oauth/access_token`,
    {
      method: 'POST',
      headers: {'content-type': 'application/x-www-form-urlencoded'},
      body: new URLSearchParams({
        grant_type: 'client_credentials',
        client_id: env.BOOK_ADVISOR_LOG_CLIENT_ID ?? '',
        client_secret: env.BOOK_ADVISOR_LOG_CLIENT_SECRET ?? '',
      }).toString(),
    },
  );
  if (!response.ok) throw new Error(`token request: ${response.status}`);
  const body = (await response.json()) as {
    access_token: string;
    expires_in: number;
  };
  cachedToken = {
    value: body.access_token,
    expiresAt: Date.now() + body.expires_in * 1000,
  };
  return cachedToken.value;
}

export async function logAdvisorEvent(
  env: Env,
  event: AdvisorEvent,
): Promise<void> {
  if (!env.BOOK_ADVISOR_LOG_CLIENT_ID || !env.BOOK_ADVISOR_LOG_CLIENT_SECRET) {
    return;
  }
  try {
    const values: Record<string, string> = {
      kind: event.kind,
      at: new Date().toISOString(),
    };
    if (event.chatId) values.chat_id = event.chatId;
    if (event.kind === 'turn') {
      values.turn = String(event.turn);
      values.source = event.source;
      values.message = redact(event.message);
      values.reply = redact(event.reply);
      values.picks = JSON.stringify(event.picks);
    } else {
      values.title = event.title;
      values.destination = event.destination;
      values.place = event.place;
    }
    const response = await fetch(
      `https://${env.PUBLIC_STORE_DOMAIN}/admin/api/${API_VERSION}/graphql.json`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-shopify-access-token': await adminToken(env),
        },
        body: JSON.stringify({
          query: `mutation SaveAdvisorEvent($metaobject: MetaobjectCreateInput!) {
            metaobjectCreate(metaobject: $metaobject) {
              userErrors { field message }
            }
          }`,
          variables: {
            metaobject: {
              type: EVENT_TYPE,
              fields: Object.entries(values)
                .filter(([, value]) => value !== '')
                .map(([key, value]) => ({key, value})),
            },
          },
        }),
      },
    );
    const body = (await response.json()) as {
      errors?: unknown;
      data?: {metaobjectCreate?: {userErrors: Array<{message: string}>}};
    };
    const problems = body.data?.metaobjectCreate?.userErrors ?? [];
    if (!response.ok || body.errors || problems.length > 0) {
      throw new Error(JSON.stringify(body.errors ?? problems));
    }
  } catch (error) {
    console.error('Book advisor event was not saved:', error);
  }
}
