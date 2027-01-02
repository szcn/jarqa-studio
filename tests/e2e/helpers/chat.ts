import { expect, type Locator, type Page } from '@playwright/test';
import {
  ConversationDetail,
  ConversationListResponse,
} from '../../../packages/contracts/src/index.ts';
import { getJson } from './fixtures.ts';

/** Helpers for the conversation screen. The server behind it is the scripted one. */

export const userMessages = (page: Page): Locator =>
  page.locator('[data-testid="message"][data-role="user"]');
export const assistantMessages = (page: Page): Locator =>
  page.locator('[data-testid="message"][data-role="assistant"]');

/** Types into the composer and sends with Enter, the way a user does. */
export async function send(page: Page, text: string): Promise<void> {
  const input = page.getByTestId('composer-input');
  await input.fill(text);
  await input.press('Enter');
}

/** Waits until there are `count` assistant replies and the last one has `status`. */
export async function expectReply(
  page: Page,
  count: number,
  status: 'completed' | 'cancelled' | 'failed' | 'interrupted' | 'streaming' = 'completed',
  timeout = 15_000,
): Promise<Locator> {
  const replies = assistantMessages(page);
  await expect(replies).toHaveCount(count, { timeout });
  const last = replies.nth(count - 1);
  await expect(last).toHaveAttribute('data-status', status, { timeout });
  return last;
}

/** Sends a message and waits for its (completed) reply; `count` is the reply's ordinal. */
export async function exchange(page: Page, text: string, count: number): Promise<Locator> {
  await send(page, text);
  return expectReply(page, count);
}

/** The id of the conversation the address points at; waits for `/c/<id>`. */
export async function conversationId(page: Page): Promise<string> {
  await expect(page).toHaveURL(/\/c\/[^/]+$/);
  return decodeURIComponent(new URL(page.url()).pathname.slice('/c/'.length));
}

/** What the server holds for a conversation, validated against the contract. */
export async function serverConversation(baseUrl: string, id: string): Promise<ConversationDetail> {
  const { status, body } = await getJson(`${baseUrl}/api/conversations/${encodeURIComponent(id)}`);
  expect(status, `GET conversation ${id}`).toBe(200);
  return ConversationDetail.parse(body);
}

export async function serverConversations(baseUrl: string): Promise<ConversationListResponse> {
  const { status, body } = await getJson(`${baseUrl}/api/conversations`);
  expect(status).toBe(200);
  return ConversationListResponse.parse(body);
}

/** Text of a stored message (its text parts joined). */
export function textOf(message: ConversationDetail['messages'][number]): string {
  return message.parts.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('');
}

/** Every non-GET request the page makes to the API, as `METHOD /path`. */
export function trackWrites(page: Page): string[] {
  const writes: string[] = [];
  page.on('request', (request) => {
    const { pathname } = new URL(request.url());
    if (request.method() !== 'GET' && pathname.startsWith('/api/')) {
      writes.push(`${request.method()} ${pathname}`);
    }
  });
  return writes;
}

/** Requests that start a model call: a new conversation, a message, a retry or an edit. */
export const isModelCall = (write: string): boolean =>
  /^POST \/api\/conversations(\/[^/]+\/messages(\/[^/]+\/(retry|edit))?)?$/.test(write);

/* ---- K-450: where a conversation is found ---- */

/** A conversation among the sidebar's last three (the person's own, newest first). */
export const recentChat = (page: Page | Locator, id: string): Locator =>
  page.locator(`[data-testid="recent-chat"][data-conversation-id="${id}"]`);

/** A conversation's row in the full-page table (`/chats`); a card below 1024 px. */
export const chatRow = (page: Page | Locator, id: string): Locator =>
  page.locator(`[data-testid="conversation-row"][data-conversation-id="${id}"]`);

/** Opens the table from the sidebar ("Tüm sohbetler") and waits for its first answer. */
export async function openChats(page: Page): Promise<void> {
  await page.getByTestId('nav-chats').click();
  await expect(page).toHaveURL(/\/chats(\?.*)?$/);
  await expect(page.getByTestId('chats-page')).toBeVisible();
  await expect(page.getByTestId('chats-loading')).toHaveCount(0);
}

/** Opens a row's menu in the table and picks an entry by its visible name. */
export async function chatRowMenu(page: Page, id: string, entry: string): Promise<void> {
  await chatRow(page, id).hover();
  await chatRow(page, id).getByTestId('conversation-menu').click();
  await page.getByRole('menuitem', { name: entry, exact: true }).click();
}
