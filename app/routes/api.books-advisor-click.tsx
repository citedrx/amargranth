import type {Route} from './+types/api.books-advisor-click';
import {logAdvisorEvent, validChatId} from '~/lib/booksAdvisorLog.server';

/** Receives the beacon sent when a visitor opens a book from the advisor. */
export async function action({request, context}: Route.ActionArgs) {
  const origin = request.headers.get('origin');
  if (!origin || new URL(request.url).host !== new URL(origin).host) {
    return new Response(null, {status: 403});
  }
  let body: Record<string, unknown> | null = null;
  try {
    body = (await request.json()) as Record<string, unknown> | null;
  } catch {
    // handled by the check below
  }
  const title = typeof body?.title === 'string' ? body.title.trim() : '';
  if (!title || title.length > 150) return new Response(null, {status: 400});

  context.waitUntil?.(
    logAdvisorEvent(context.env, {
      kind: 'click',
      chatId: validChatId(body?.chatId),
      title,
      destination: body?.destination === 'own_site' ? 'own_site' : 'amazon',
      place: body?.place === 'shortlist' ? 'shortlist' : 'chat',
    }),
  );
  return new Response(null, {status: 204});
}
