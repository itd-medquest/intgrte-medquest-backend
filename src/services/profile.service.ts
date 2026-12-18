import { randomUUID } from 'node:crypto';
import * as profiles from '../repositories/user-profiles.repository.js';
import * as users from '../repositories/user.repository.js';
import { create as audit } from '../repositories/audit-logs.repository.js';
import { withTransaction } from '../repositories/unit-of-work.repository.js';
import { HttpError } from '../utils/http-error.js';
import { normalizeProfilePhoto } from '../utils/profile-photo.js';
import type { UpdateProfileInput } from '../validations/profile.validation.js';

export async function profile(userId: string) {
  const [user, saved] = await Promise.all([users.findById(userId), profiles.findByUser(userId)]);
  if (!user?.active) throw new HttpError(403, 'Akun tidak aktif.');
  return {
    name: user.name,
    employeeCode: saved?.employeeCode ?? null,
    image: saved ? saved.image : user.image,
    version: saved?.version ?? 0,
  };
}
export async function updateProfile(userId: string, input: UpdateProfileInput) {
  const image =
    typeof input.image === 'string' ? await normalizeProfilePhoto(input.image) : input.image;
  return withTransaction(async (tx) => {
    const [user] = await users.lockByIds([userId], tx);
    if (!user?.active) throw new HttpError(403, 'Akun tidak aktif.');
    const previous = await profiles.findByUser(userId, tx);
    if (input.expectedVersion !== (previous?.version ?? 0))
      throw new HttpError(409, 'Profil sudah diperbarui. Muat ulang profil sebelum menyimpan.');
    const saved = {
      userId,
      employeeCode: input.employeeCode ?? previous?.employeeCode ?? null,
      image: image === undefined ? (previous ? previous.image : user.image) : image,
      version: (previous?.version ?? 0) + 1,
      updatedAt: new Date(),
    };
    await profiles.save(saved, tx);
    await audit(
      {
        id: randomUUID(),
        actorId: userId,
        action: 'profile.update',
        entityId: userId,
        details: {
          fields: [
            ...(input.employeeCode !== undefined ? ['employeeCode'] : []),
            ...(image !== undefined ? ['image'] : []),
          ],
          version: saved.version,
        },
      },
      tx,
    );
    return {
      name: user.name,
      employeeCode: saved.employeeCode,
      image: saved.image,
      version: saved.version,
    };
  });
}
