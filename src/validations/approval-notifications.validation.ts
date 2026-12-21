import { z } from 'zod';
import { createInsertSchema } from 'drizzle-zod';
import { approvalPush } from '../db/schema/index.js';

// A client-supplied subscription must never turn the worker into an arbitrary HTTP client.
const endpoint = z
  .string()
  .max(2048)
  .refine((value) => {
    const url = URL.parse(value);
    return (
      !!url &&
      url.protocol === 'https:' &&
      !url.port &&
      !url.username &&
      !url.password &&
      /^(fcm\.googleapis\.com|updates\.push\.services\.mozilla\.com|(?:[a-z0-9-]+\.)*push\.apple\.com|(?:[a-z0-9-]+\.)*notify\.windows\.com)$/.test(
        url.hostname,
      )
    );
  });
export const pushInput = createInsertSchema(approvalPush, {
  subscription: z.object({
    endpoint,
    keys: z.object({
      auth: z.string().regex(/^[\w-]{22}$/),
      p256dh: z
        .string()
        .regex(/^[\w-]{87}$/)
        .refine((v) => Buffer.from(v, 'base64url')[0] === 4),
    }),
  }),
}).pick({ subscription: true });
