import { findById } from '../repositories/user.repository.js';
import { HttpError } from '../utils/http-error.js';
import { accessSnapshot } from './access.service.js';
import { findByUser } from '../repositories/user-profiles.repository.js';

export async function authenticatedActor(userId: string | undefined) {
  if (!userId) throw new HttpError(401, 'Silakan masuk terlebih dahulu.');
  const actor = await findById(userId);
  if (!actor?.active) throw new HttpError(403, 'Akun dinonaktifkan. Hubungi administrator.');
  const profile = await findByUser(actor.id);
  return {
    ...actor,
    image: profile ? profile.image : actor.image,
    employeeCode: profile?.employeeCode ?? null,
    ...(await accessSnapshot(actor.id, actor.role)),
  };
}
