import { z } from 'zod';
import { Id, Timestamp } from './common.ts';

export const UserInputField = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('text'),
    name: z.string(),
    label: z.string(),
    required: z.boolean().default(true),
  }),
  z.object({
    type: z.literal('choice'),
    name: z.string(),
    label: z.string(),
    options: z.array(z.object({ value: z.string(), label: z.string() })).min(1),
    multiple: z.boolean().default(false),
  }),
  /**
   * TASLAK (kullanılmıyor). Gerçek gizli girdi `AgentQuestion` `kind: 'secret'` ile gelir:
   * değer sohbete, olaya, loga ve diske yazılmaz; koşunun bellekteki kasasında yaşar ve
   * koşu bitince silinir (`docs/EXECUTION.md`).
   */
  z.object({ type: z.literal('secret'), name: z.string(), label: z.string() }),
]);
export type UserInputField = z.infer<typeof UserInputField>;

const RequestBase = {
  id: Id,
  conversationId: Id.optional(),
  runId: Id.optional(),
  agentId: Id.optional(),
  title: z.string(),
  description: z.string().optional(),
  status: z.enum(['open', 'answered', 'expired', 'cancelled']),
  createdAt: Timestamp,
};

export const UserInputRequest = z.object({
  ...RequestBase,
  fields: z.array(UserInputField).min(1),
});
export type UserInputRequest = z.infer<typeof UserInputRequest>;

export const ApprovalRequest = z.object({
  ...RequestBase,
  /** Onaylanacak işlem: örn. dış sisteme yazma. */
  action: z.object({
    kind: z.enum(['external_write', 'skill_change', 'permission_grant', 'destructive']),
    target: z.string(),
    summary: z.string(),
  }),
  decision: z.enum(['approved', 'rejected']).optional(),
});
export type ApprovalRequest = z.infer<typeof ApprovalRequest>;
