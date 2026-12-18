import { z } from 'zod';

// The server validates company scope before persisting and reading the source file.
export const readVendorInvoiceBody = z
  .object({
    companyId: z
      .string()
      .min(1)
      .max(100)
      .regex(/^[\w-]+$/),
  })
  .strict();
export const extractedVendorPages = z.object({
  pages: z
    .array(
      z.object({
        width: z.number().positive(),
        extraction: z.enum(['text', 'ocr']),
        confidence: z.number().min(0).max(100).optional(),
        tokens: z
          .array(
            z.object({
              text: z.string().max(250000),
              x: z.number(),
              y: z.number(),
              width: z.number().optional(),
              confidence: z.number().optional(),
            }),
          )
          .max(50000),
      }),
    )
    .min(1)
    .max(20),
});
