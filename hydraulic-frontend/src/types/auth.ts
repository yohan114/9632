export type { AuthUser, SessionPolicy } from '@workshopone/shared-types';

export type UserRole =
  | 'admin'
  | 'manager'
  | 'cashier'
  | 'viewer'
  | 'workshop_supervisor'
  | 'operations_manager'
  | 'ho_accounts'
  | 'dgm'
  | 'chairman'
  | 'workshop_accounts';

export interface UserSession {
  sessionId: string;
  ipAddress: string;
  userAgent: string;
  createdAt: string;
  lastSeenAt: string;
  isCurrent: boolean;
}

export interface AuthStatusResponse {
  authEnabled: boolean;
  authenticated: boolean;
  hasHydraulicAccess?: boolean;
  embeddedInWorkshopOne?: boolean;
  username: string | null;
  fullName?: string | null;
  role: UserRole | null;
  roles?: string[];
  permissions?: string[];
  canManageUsers?: boolean;
  usingDefaultPassword?: boolean;
}

export interface LoginResponse {
  token: string;
  username: string;
  role: UserRole;
  sessionId: string;
  expiresIn: number;
}
