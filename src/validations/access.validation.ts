import { z } from 'zod';
import { createInsertSchema } from 'drizzle-zod';
import { userAccessPolicies } from '../db/schema/access.schema.js';
import { workspaceIds, accessMenus, workspaceMenus } from '../config/access.js';
const grant = z
  .object({
    workspace: z.enum(workspaceIds),
    menus: z.array(z.enum(accessMenus)).min(1).max(accessMenus.length),
  })
  .strict();
export const accessGrantsSchema = createInsertSchema(userAccessPolicies)
  .pick({ grants: true })
  .extend({ grants: z.array(grant).max(workspaceIds.length) })
  .shape.grants.superRefine((grants, context) => {
    if (new Set(grants.map((grant) => grant.workspace)).size !== grants.length)
      context.addIssue({ code: 'custom', message: 'Ruang kerja tidak boleh berulang.' });
    grants.forEach((grant, index) => {
      if (
        new Set(grant.menus).size !== grant.menus.length ||
        grant.menus.some((menu) => !workspaceMenus[grant.workspace].includes(menu))
      )
        context.addIssue({
          code: 'custom',
          path: [index, 'menus'],
          message: 'Menu tidak valid untuk ruang kerja ini.',
        });
    });
  });
