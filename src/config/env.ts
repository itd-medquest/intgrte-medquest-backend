import 'dotenv/config';
import { z } from 'zod';
export const config = z
  .object({
    PORT: z.coerce.number().default(4000),
    FRONTEND_URL: z.url().default('http://localhost:3000'),
    BETTER_AUTH_URL: z.url().default('http://localhost:4000'),
    BETTER_AUTH_SECRET: z.string().min(32),
    DATABASE_URL: z
      .string()
      .url()
      .refine(
        (value) => value.startsWith('mysql://'),
        'DATABASE_URL harus memakai mysql://. PostgreSQL/PGlite hanya didukung sebagai sumber export akun.',
      ),
    DATABASE_SSL: z.enum(['true', 'false']).default('false'),
    INTEGRATION_MODE: z.enum(['simulation', 'live']).default('simulation'),
    RUN_WORKER: z.string().default('true'),
    VAPID_PUBLIC_KEY: z.string().optional(),
    VAPID_PRIVATE_KEY: z.string().optional(),
    VAPID_SUBJECT: z.string().optional(),
    RUN_PV_WORKER: z.enum(['true', 'false']).default('true'),
    IMPORT_PACKAGE_TAX_POLICY: z.enum(['blocked', 'proportional']).default('blocked'),
    ENCRYPTION_KEY: z.string().optional(),
    RESEND_API_KEY: z.string().default(''),
    RESEND_FROM: z.string().min(1).default('intgrte <onboarding@resend.dev>'),
    NODE_ENV: z.string().default('development'),
  })
  .parse(process.env);

// Live delivery is enabled explicitly through the encrypted Accurate connection settings.
// Each submission records its destination and payload before entering the worker queue.
