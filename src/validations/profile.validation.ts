import { createInsertSchema } from 'drizzle-zod';
import { z } from 'zod';
import { userProfiles } from '../db/schema/index.js';

export const updateProfileInput = createInsertSchema(userProfiles)
  .pick({ employeeCode: true, image: true })
  .extend({
    employeeCode: z
      .string()
      .trim()
      .min(1)
      .max(40)
      .regex(
        /^[a-zA-Z0-9][a-zA-Z0-9 ._/-]*$/,
        'Gunakan huruf, angka, spasi, titik, garis miring, atau tanda hubung.',
      )
      .transform((value) => value.toUpperCase())
      .optional(),
    image: z
      .string()
      .max(90000)
      .regex(
        /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/,
        'Gunakan foto PNG, JPG, atau WebP.',
      )
      .nullable()
      .optional(),
    expectedVersion: z.number().int().nonnegative(),
  })
  .strict()
  .refine(
    (value) => value.employeeCode !== undefined || value.image !== undefined,
    'Tidak ada perubahan profil.',
  );
export type UpdateProfileInput = z.output<typeof updateProfileInput>;
