import type { FastifyReply } from 'fastify';

/** Aborted when the caller goes away before its answer is out (K-240). */
export function clientGone(reply: FastifyReply): AbortSignal {
  const controller = new AbortController();
  reply.raw.once('close', () => {
    if (!reply.raw.writableFinished) controller.abort();
  });
  return controller.signal;
}
