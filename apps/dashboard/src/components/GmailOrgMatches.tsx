/**
 * GmailOrgMatches — list of orgs detected via a Gmail listserv scan
 * (`useGmailScan`): just the club's photo and name, with Follow / Not a
 * member actions.
 *
 * Shared between the onboarding "scan your Gmail" step and the Profile
 * page's "scan my Gmail for existing subscriptions" entry point. Purely presentational: the
 * caller owns the match list, mutation wiring (`follows.follow` /
 * `gmailMatches.dismissSuggestion`), and removes an org from `matches` once
 * the user has decided on it.
 */

import { Avatar, Button } from "@app/ui";
import type { Id } from "../../convex/_generated/dataModel";
import type { PublicOrg } from "../../convex/orgs";

export interface GmailOrgMatchesProps {
  matches: PublicOrg[];
  pendingIds: ReadonlySet<Id<"orgs">>;
  onFollow: (orgId: Id<"orgs">) => void;
  onDismiss: (orgId: Id<"orgs">) => void;
}

interface GmailMatchCardProps {
  org: PublicOrg;
  pending: boolean;
  onFollow: () => void;
  onDismiss: () => void;
}

function GmailMatchCard({
  org,
  pending,
  onFollow,
  onDismiss,
}: GmailMatchCardProps) {
  return (
    <li
      className={[
        "flex min-w-0 items-center justify-between gap-[var(--space-3)]",
        "rounded-[var(--radius-card)] bg-[var(--color-surface)]",
        "border border-[var(--color-border)]",
        "px-[var(--space-4)] py-[var(--space-3)]",
      ].join(" ")}
    >
      {/* wrap-anywhere is inherited by Avatar's label so long org names
          (including single unbroken words) wrap instead of overflowing. */}
      <div className="min-w-0 wrap-anywhere">
        <Avatar avatars={[{ name: org.name, src: org.avatarUrl }]} />
      </div>

      <div className="flex shrink-0 gap-[var(--space-2)]">
        <Button
          variant="secondary"
          size="sm"
          onClick={onDismiss}
          disabled={pending}
        >
          Not a member
        </Button>
        <Button
          variant="primary"
          size="sm"
          onClick={onFollow}
          disabled={pending}
        >
          Follow
        </Button>
      </div>
    </li>
  );
}

export function GmailOrgMatches({
  matches,
  pendingIds,
  onFollow,
  onDismiss,
}: GmailOrgMatchesProps) {
  if (matches.length === 0) return null;

  return (
    <ul
      className="flex w-full flex-col gap-[var(--space-2)]"
      aria-label="Clubs detected from your Gmail"
    >
      {matches.map((org) => (
        <GmailMatchCard
          key={org._id}
          org={org}
          pending={pendingIds.has(org._id)}
          onFollow={() => onFollow(org._id)}
          onDismiss={() => onDismiss(org._id)}
        />
      ))}
    </ul>
  );
}
