export interface AuthUser {
  id: number;
  username: string;
  fullName: string;
  roles: string[];
  permissions?: Record<string, unknown>;
  caps?: string[];
  mustChangePassword?: boolean;
}

export interface SessionPolicy {
  idleMinutes: number;
  ttlHours: number;
}
