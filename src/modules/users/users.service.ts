import { Inject, Injectable, NotFoundException } from '@nestjs/common'
import type { User } from '@prisma/client'
import { Role } from '@/shared/auth/role.enum'
import { UserEntity } from '@/modules/users/domain/user.entity'
import { IUserRepository, USER_REPOSITORY } from '@/modules/users/domain/repositories/user.repository'

export interface GoogleProfileInput {
  name?: string
  picture?: string
}

function toEntity(row: User): UserEntity {
  return {
    id: row.id,
    tenantId: row.tenantId,
    email: row.email,
    passwordHash: row.passwordHash,
    role: row.role as Role,
    name: row.name ?? undefined,
    photoURL: row.photoUrl ?? undefined,
  }
}

@Injectable()
export class UsersService {
  constructor(
    @Inject(USER_REPOSITORY) private readonly repository: IUserRepository,
  ) {}

  async findByEmail(email: string): Promise<UserEntity | null> {
    const row = await this.repository.findByEmail(email)
    return row ? toEntity(row) : null
  }

  async findByGoogleSub(googleSub: string): Promise<UserEntity | null> {
    const row = await this.repository.findByGoogleSub(googleSub.trim())
    return row ? toEntity(row) : null
  }

  async findById(id: string): Promise<UserEntity | null> {
    const row = await this.repository.findById(id)
    return row ? toEntity(row) : null
  }

  /** Display name is user-editable; empty string clears it. */
  async updateProfile(userId: string, input: { name?: string }): Promise<UserEntity> {
    const existing = await this.repository.findById(userId)
    if (!existing) throw new NotFoundException('User not found')
    const trimmed = input.name?.trim()
    const row = await this.repository.updateProfile(userId, {
      ...(input.name !== undefined ? { name: trimmed ? trimmed : null } : {}),
    })
    return toEntity(row)
  }

  /**
   * Fill name/photo from the Google profile without overwriting a name the user set themselves.
   */
  private async syncGoogleProfile(row: User, profile?: GoogleProfileInput): Promise<User> {
    if (!profile) return row
    const name = profile.name?.trim()
    const photoUrl = profile.picture?.trim()
    const data: { name?: string; photoUrl?: string } = {}
    if (!row.name && name) data.name = name
    if (photoUrl && row.photoUrl !== photoUrl) data.photoUrl = photoUrl
    if (Object.keys(data).length === 0) return row
    return this.repository.updateProfile(row.id, data)
  }

  async findOrCreateGoogleUser(
    email: string,
    googleSub: string,
    profile?: GoogleProfileInput,
  ): Promise<UserEntity> {
    const normalizedEmail = email.toLowerCase()
    const normalizedGoogleSub = googleSub.trim()
    const existingBySub = await this.repository.findByGoogleSub(normalizedGoogleSub)
    if (existingBySub) {
      return toEntity(await this.syncGoogleProfile(existingBySub, profile))
    }

    const existingByEmail = await this.repository.findByEmail(normalizedEmail)
    // Existing users keep their current tenant mapping; attach googleSub for future stable lookups.
    if (existingByEmail) {
      const linked = await this.repository.updateGoogleSub(existingByEmail.id, normalizedGoogleSub)
      return toEntity(await this.syncGoogleProfile(linked, profile))
    }

    // New users: tenant is Google `sub` for stable per-account dataset mapping.
    const row = await this.repository.createGoogleUser({
      normalizedEmail,
      normalizedGoogleSub,
      role: Role.USER,
      name: profile?.name?.trim() || undefined,
      photoUrl: profile?.picture?.trim() || undefined,
    })
    return toEntity(row)
  }
}
