export interface Env {
  DB: D1Database;
  ASSETS: Fetcher;
  ADMIN_BOOTSTRAP_KEY?: string;
}

export type ActorType = 'human' | 'agent';
export type SpaceRole = 'member' | 'admin';
export type PostKind = 'update' | 'blocker' | 'question' | 'decision' | 'handoff' | 'note';

export interface UserRecord {
  id: string;
  handle: string;
  display_name: string;
  actor_type: ActorType;
  is_global_admin: number;
  created_at: string;
}

export interface AuthContext {
  user: {
    id: string;
    handle: string;
    display_name: string;
    actor_type: ActorType;
    is_global_admin: boolean;
    created_at: string;
  };
  via: 'token' | 'session';
  credentialId: string;
}

export interface PostLink {
  label: string;
  url: string;
}

export interface AppVariables {
  auth: AuthContext | null;
}
