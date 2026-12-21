import type { WorkspaceGrant } from '../config/access.js';
export type Actor = {
  id: string;
  name: string;
  email: string;
  role: string;
  active: boolean;
  employeeCode?: string | null;
  image?: string | null;
  access?: WorkspaceGrant[];
  accessVersion?: number;
};

declare global {
  namespace Express {
    interface Request {
      authSessionId: string;
      actor: Actor;
    }
  }
}
