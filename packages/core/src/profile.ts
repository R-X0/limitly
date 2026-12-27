/**
 * Best-effort identity lookup after OAuth connect.
 *
 * GET https://api.anthropic.com/api/oauth/profile with the same CLI fingerprint
 * as the usage client. Limitly's scopes include user:profile, so this succeeds
 * for tracker-connected accounts (setup-tokens with only user:inference 403 —
 * we tolerate that and return nulls). Used to fill display_name (email) and
 * org_id (organization uuid) so seats can be grouped by company on /team.
 */
import type { FetchLike } from "./types";

export const PROFILE_URL = "https://api.anthropic.com/api/oauth/profile";

export interface ProfileIdentity {
  email: string | null;
  displayName: string | null;
  organizationUuid: string | null;
  organizationName: string | null;
}

export async function fetchProfile(opts: {
  access_token: string;
  fetchImpl?: FetchLike;
}): Promise<ProfileIdentity | null> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  let res: Response;
  try {
    res = await fetchImpl(PROFILE_URL, {
      headers: {
        authorization: `Bearer ${opts.access_token}`,
        "anthropic-beta": "oauth-2025-04-20",
        "user-agent": "claude-cli/2.1.322 (external, cli)",
      },
    });
  } catch {
    return null; // identity is best-effort; never block the connect flow
  }
  if (!res.ok) return null;
  const j = (await res.json().catch(() => null)) as any;
  if (!j) return null;
  return {
    email: j.account?.email_address ?? j.email_address ?? j.email ?? null,
    displayName: j.account?.full_name ?? j.full_name ?? j.name ?? null,
    organizationUuid: j.organization?.uuid ?? j.organization_uuid ?? null,
    organizationName: j.organization?.name ?? j.organization_name ?? null,
  };
}
