// Scans the signed-in user's own recent Gmail for senders that match a known
// Loop listserv, and suggests following the matching orgs. Unlike
// `ingestion.ts` (which ingests mail into a single shared admin inbox), this
// never persists anything from the user's inbox — only the final matched
// `orgId`s the user actually acts on (via `follows` or
// `orgSuggestionDismissals`) ever reach the database.

import { ConvexError, v } from "convex/values";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { internalQuery } from "./_generated/server";
import { authedAction, authedMutation } from "./lib/auth";
import {
  batchFetchMessages,
  extractEmailAddress,
  extractEmails,
  gmailFetch,
} from "./lib/gmailBatch";
import { projectOrg, type PublicOrg } from "./orgs";

const GMAIL_MESSAGES_URL =
  "https://gmail.googleapis.com/gmail/v1/users/me/messages";
const GMAIL_PROFILE_URL =
  "https://gmail.googleapis.com/gmail/v1/users/me/profile";

/** Keeps the scan to recent subscriptions instead of a student's whole inbox history. */
const SCAN_QUERY = "newer_than:12m";
const MESSAGES_PER_PAGE = 500;
/** Safety cap (~5000 messages) so a very large inbox can't run away in one action call. */
const MAX_PAGES = 10;
const BATCH_SIZE = 100;
/**
 * List mail names its list in the recipient/list headers, not `From` (which
 * is usually the individual who posted), so all of these are requested.
 */
const SCAN_HEADERS = ["From", "To", "Cc", "List-Id", "List-Post", "Sender"];
const LOG_PREFIX = "[gmailScan]";

type GmailListResponse = {
  messages?: Array<{ id: string }>;
  nextPageToken?: string;
};

type GmailProfileResponse = {
  emailAddress?: string;
};

type GmailMetadataMessage = {
  id?: string;
  payload?: { headers?: Array<{ name?: string; value?: string }> };
};

async function fetchRecentMessageIds(accessToken: string): Promise<string[]> {
  const ids: string[] = [];
  let pageToken: string | undefined;
  let pages = 0;

  do {
    const url = new URL(GMAIL_MESSAGES_URL);
    url.searchParams.set("maxResults", String(MESSAGES_PER_PAGE));
    url.searchParams.set("q", SCAN_QUERY);
    if (pageToken) url.searchParams.set("pageToken", pageToken);

    const response = await gmailFetch<GmailListResponse>(
      url.toString(),
      accessToken,
    );
    ids.push(...(response.messages?.map((message) => message.id) ?? []));
    pages += 1;
    pageToken = pages < MAX_PAGES ? response.nextPageToken : undefined;
  } while (pageToken);

  return [...new Set(ids)];
}

function headerValue(message: GmailMetadataMessage, name: string): string {
  return (
    message.payload?.headers?.find(
      (header) => header.name?.toLowerCase() === name.toLowerCase(),
    )?.value ?? ""
  );
}

/** Every address a message names in its sender, recipient, or list headers. */
function addressesFromMessage(message: GmailMetadataMessage): string[] {
  const from = headerValue(message, "From");
  return [
    ...(from ? [extractEmailAddress(from)] : []),
    ...SCAN_HEADERS.filter((name) => name !== "From").flatMap((name) =>
      extractEmails(headerValue(message, name)),
    ),
    // `List-Id` is usually `<eship-l.lists.cornell.edu>` with no `@`, so
    // convert its `<list>.<host>` form back to `list@host` as well.
    ...listIdAddresses(headerValue(message, "List-Id")),
  ];
}

function listIdAddresses(listId: string): string[] {
  const match = listId.match(/<([^.>]+)\.(lists\.cornell\.edu)>/i);
  return match ? [`${match[1]}@${match[2]}`.toLowerCase()] : [];
}

/**
 * Scans the last 12 months of the caller's Gmail for every address named in
 * the sender, recipient, and list headers (list mail is usually *from* the
 * individual poster and *to* the list), and matches them against known
 * listserv addresses. Returns orgs the user isn't already
 * following and hasn't already dismissed a suggestion for; the raw sender
 * list is discarded once matching is done.
 */
export const scanRecentSenders = authedAction({
  args: { accessToken: v.string() },
  handler: async (ctx, args): Promise<PublicOrg[]> => {
    const profile = await gmailFetch<GmailProfileResponse>(
      GMAIL_PROFILE_URL,
      args.accessToken,
    );
    if (profile.emailAddress?.toLowerCase() !== ctx.user.email?.toLowerCase()) {
      throw new ConvexError({
        code: "GMAIL_ACCOUNT_MISMATCH",
        message:
          "The Gmail account you granted access to doesn't match your signed-in account.",
      });
    }

    const startedAt = Date.now();
    console.log(`${LOG_PREFIX} start user=${ctx.user._id}`);

    const messageIds = await fetchRecentMessageIds(args.accessToken);
    console.log(
      `${LOG_PREFIX} listed ${messageIds.length} message ids (q="${SCAN_QUERY}")`,
    );

    const messages = await batchFetchMessages<GmailMetadataMessage>(
      messageIds,
      args.accessToken,
      {
        format: "metadata",
        metadataHeaders: SCAN_HEADERS,
        batchSize: BATCH_SIZE,
      },
    );
    console.log(
      `${LOG_PREFIX} fetched metadata for ${messages.length}/${messageIds.length} messages`,
    );

    const seenAddresses = new Set<string>();
    for (const message of messages) {
      for (const address of addressesFromMessage(message)) {
        seenAddresses.add(address);
      }
    }
    const cornellListAddresses = [...seenAddresses].filter((address) =>
      address.endsWith("@lists.cornell.edu"),
    );
    console.log(
      `${LOG_PREFIX} ${seenAddresses.size} unique addresses, ` +
        `${cornellListAddresses.length} @lists.cornell.edu: ` +
        cornellListAddresses.slice(0, 50).join(", "),
    );

    const listservs = await ctx.runQuery(
      internal.ingestion.getMatchableListservs,
      {},
    );
    const linkedListservs = listservs.filter(
      (listserv) => listserv.organizationId !== undefined,
    );
    console.log(
      `${LOG_PREFIX} ${listservs.length} matchable listservs ` +
        `(${linkedListservs.length} linked to an org)`,
    );

    const matchedOrgIds = new Set<Id<"orgs">>();
    for (const listserv of linkedListservs) {
      if (!listserv.organizationId) continue;
      const matchedAddress = [listserv.listEmail, ...listserv.senderEmails]
        .map((address) => address.toLowerCase())
        .find((address) => seenAddresses.has(address));
      if (matchedAddress) {
        matchedOrgIds.add(listserv.organizationId);
        console.log(
          `${LOG_PREFIX} match listserv=${listserv.listEmail} via ${matchedAddress} -> org=${listserv.organizationId}`,
        );
      }
    }

    const unmatchedLists = cornellListAddresses.filter(
      (address) =>
        !listservs.some(
          (listserv) => listserv.listEmail.toLowerCase() === address,
        ),
    );
    if (unmatchedLists.length > 0) {
      console.log(
        `${LOG_PREFIX} ${unmatchedLists.length} Cornell lists in inbox with no listservs row: ` +
          unmatchedLists.slice(0, 50).join(", "),
      );
    }

    if (matchedOrgIds.size === 0) {
      console.log(
        `${LOG_PREFIX} done: 0 matched orgs in ${Date.now() - startedAt}ms`,
      );
      return [];
    }

    const unseen = await ctx.runQuery(internal.gmailMatches.filterUnseenOrgs, {
      userId: ctx.user._id,
      orgIds: [...matchedOrgIds],
    });
    console.log(
      `${LOG_PREFIX} done: ${matchedOrgIds.size} matched orgs, ` +
        `${unseen.length} after dropping followed/dismissed/hidden, ` +
        `${Date.now() - startedAt}ms`,
    );
    return unseen;
  },
});

/**
 * Drops orgs the user already follows or already dismissed a suggestion for,
 * and projects the rest. Runs as a query (rather than inline in the action)
 * because actions have no `ctx.db` of their own.
 */
export const filterUnseenOrgs = internalQuery({
  args: { userId: v.id("users"), orgIds: v.array(v.id("orgs")) },
  handler: async (ctx, args): Promise<PublicOrg[]> => {
    const results: PublicOrg[] = [];

    for (const orgId of args.orgIds) {
      const [follow, dismissal] = await Promise.all([
        ctx.db
          .query("follows")
          .withIndex("by_user_and_org", (q) =>
            q.eq("userId", args.userId).eq("orgId", orgId),
          )
          .unique(),
        ctx.db
          .query("orgSuggestionDismissals")
          .withIndex("by_user_and_org", (q) =>
            q.eq("userId", args.userId).eq("orgId", orgId),
          )
          .unique(),
      ]);
      if (follow !== null || dismissal !== null) continue;

      const org = await ctx.db.get(orgId);
      if (org !== null && org.orgStatus !== "hidden") {
        results.push(projectOrg(org));
      }
    }

    return results;
  },
});

/** Records that the user said they're not a member of a suggested org, so future scans stop suggesting it. */
export const dismissSuggestion = authedMutation({
  args: { orgId: v.id("orgs") },
  handler: async (ctx, args) => {
    const existing = await ctx.db
      .query("orgSuggestionDismissals")
      .withIndex("by_user_and_org", (q) =>
        q.eq("userId", ctx.user._id).eq("orgId", args.orgId),
      )
      .unique();
    if (existing !== null) return null;

    await ctx.db.insert("orgSuggestionDismissals", {
      userId: ctx.user._id,
      orgId: args.orgId,
      createdAt: Date.now(),
    });
    return null;
  },
});
