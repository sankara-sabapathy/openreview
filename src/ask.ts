/**
 * In-thread Q&A (issue #23): `/ask <question>` on a PR answers from the
 * diff, and reactions on bot comments are logged as structured feedback
 * signal (the learning half of issue #43; no behavior change yet).
 */

export const ASK_COMMAND = "/ask";

/** A parsed `/ask` comment: the question plus any `>`-quoted context. */
export type AskRequest = {
  /** The question with quote lines removed. */
  question: string;
  /** `>`-quoted lines, unquoted and joined (may be empty). */
  quoted: string;
};

/**
 * Parse an issue-comment body as an `/ask` invocation. Returns null unless
 * the trimmed body starts with `/ask` (case-insensitive); a bare `/ask`
 * with no question is also null so the caller can post usage instead.
 */
export function parseAskComment(body: string | undefined): AskRequest | null {
  if (!body) return null;
  const lines = body.trim().split("\n");
  const first = (lines[0] ?? "").trim();
  if (first.toLowerCase() !== ASK_COMMAND && !first.toLowerCase().startsWith(ASK_COMMAND + " ")) return null;
  const rest = [first.slice(ASK_COMMAND.length), ...lines.slice(1)].join("\n");
  const quoted: string[] = [];
  const question: string[] = [];
  for (const line of rest.split("\n")) {
    const t = line.trim();
    if (t.startsWith(">")) quoted.push(t.replace(/^>\s?/, ""));
    else if (t) question.push(t);
  }
  const q = question.join("\n").trim();
  if (!q) return null;
  return { question: q, quoted: quoted.join("\n").trim() };
}

/**
 * Render the Q&A prompt. Grounded in the (possibly truncated) PR diff plus
 * the previous round's recorded findings; the quoted reply context comes
 * last so a quoted finding stays adjacent to the question about it.
 */
export function buildAskPrompt(opts: {
  diff: string;
  priorFindings: { file: string; line?: number; comment: string }[];
  quoted: string;
  question: string;
}): { system: string; user: string } {
  const system =
    "You answer questions about a pull request under review. " +
    "Ground every claim in the diff below; say plainly when the diff does not contain the answer. " +
    "Reply in markdown, concise: short paragraphs and bullets. No JSON, no code fences unless showing code.";
  const prior =
    opts.priorFindings.length > 0
      ? opts.priorFindings
          .slice(0, 20)
          .map((f, i) => `${i + 1}. ${f.file}${f.line !== undefined ? `:${f.line}` : ""} — ${f.comment.replace(/\s+/g, " ").slice(0, 200)}`)
          .join("\n")
      : "(no prior findings recorded)";
  const quoted = opts.quoted ? `\n\nQuoted context from the thread:\n${opts.quoted.slice(0, 2000)}` : "";
  return {
    system,
    user:
      `PR diff (truncated):\n\n${opts.diff}\n\n` +
      `Previous round's recorded findings:\n${prior}` +
      quoted +
      `\n\nQuestion: ${opts.question}`,
  };
}

import { parseAssociations } from "./authorize.js";
import type { ProviderConfig } from "./config.js";
import { resolveDottedProvider } from "./providers.js";

/** Write-access check shared with the review gate (issue #59): the BASE-repo
 * secrets are live on issue_comment, so only OWNER/MEMBER/COLLABORATOR
 * (or the configured override list) may spend provider budget. */
export function isAskAllowed(authorAssociation: string | undefined, allowedRaw: string | undefined): boolean {
  const allowed = parseAssociations(allowedRaw);
  const association = (authorAssociation ?? "NONE").trim().toUpperCase();
  return allowed.includes(association);
}

/** Resolve the answering provider: the first review's main, dotted refs
 * included (issue #67). Pure so the no-provider branch is unit-tested
 * instead of only live-tested. */
export function resolveAskProvider(config: {
  reviews: { main: { provider: string } }[];
  providers: Record<string, ProviderConfig>;
}): { ok: true; provider: ProviderConfig; providerName: string } | { ok: false; reason: string } {
  const mainDef = config.reviews[0]?.main;
  if (!mainDef) return { ok: false, reason: "no reviews configured" };
  const direct = config.providers[mainDef.provider];
  if (direct) return { ok: true, provider: direct, providerName: mainDef.provider };
  if (mainDef.provider.includes(".")) {
    try {
      const { config: resolved } = resolveDottedProvider(config.providers, mainDef.provider);
      return { ok: true, provider: resolved, providerName: mainDef.provider };
    } catch (e) {
      return { ok: false, reason: (e as Error).message };
    }
  }
  return { ok: false, reason: `unknown provider '${mainDef.provider}'` };
}

/** One bot comment's reaction signal. Inline review comments also carry the
 * file/line/excerpt so negative reactions can be rolled up per finding (R4). */
export type CommentReactions = {
  kind?: "sticky" | "inline" | "answer";
  commentId: number;
  url: string;
  file?: string;
  line?: number;
  excerpt?: string;
  counts: Record<string, number>;
};

/**
 * Aggregate reactions on the bot's own PR comments (sticky + replies).
 * Inline review-thread reactions need per-review-comment IDs, which runs
 * do not retain — documented residual, not silent loss: the sticky is the
 * durable feedback surface. Never throws: signal collection must not fail
 * a review or an answer.
 */
export async function collectFeedbackSignals(
  octokit: {
    paginate: (...args: any[]) => Promise<any[]>;
    rest: {
      issues: { listComments: unknown };
      reactions: { listForIssueComment: (p: any) => Promise<{ data: any[] }> };
    };
  },
  owner: string,
  repo: string,
  prNumber: number,
  botMarker = "<!-- openreview:"
): Promise<{ comments: CommentReactions[]; totals: Record<string, number>; replies?: number }> {
  const comments: CommentReactions[] = [];
  const totals: Record<string, number> = {};
  try {
    const all = await octokit.paginate(octokit.rest.issues.listComments as any, {
      owner,
      repo,
      issue_number: prNumber,
      per_page: 100,
    });
    const botComments = all.filter(
      (c: any) => c?.user?.type === "Bot" && typeof c?.body === "string" && c.body.includes(botMarker)
    );
    const replies = all.filter(
      (c: any) => c?.user?.type !== "Bot" && typeof c?.body === "string" && c.body.trim() !== ""
    ).length;
    for (const c of botComments.slice(0, 20)) {
      const { data } = await octokit.rest.reactions.listForIssueComment({
        owner,
        repo,
        comment_id: c.id,
      });
      const counts: Record<string, number> = {};
      for (const r of data ?? []) {
        const key = String((r as any).content ?? "unknown");
        counts[key] = (counts[key] ?? 0) + 1;
        totals[key] = (totals[key] ?? 0) + 1;
      }
      comments.push({
        kind: c.body.includes("openreview:sticky") ? "sticky" : "answer",
        commentId: c.id,
        url: c.html_url ?? "",
        excerpt: c.body.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 300),
        counts,
      });
    }
    // Inline review-comment reactions (per-finding signal). GitHub embeds
    // reaction counts on the comment object, so this is one bounded list call
    // (first 100 inline comments; residual documented for huge PRs).
    const pulls = (octokit.rest as any).pulls;
    if (pulls?.listReviewComments) {
      try {
        const res = await pulls.listReviewComments({ owner, repo, pull_number: prNumber, per_page: 100 });
        for (const c of (res?.data ?? []) as any[]) {
          if (c?.user?.type !== "Bot" || typeof c?.body !== "string") continue;
          const counts: Record<string, number> = {};
          for (const [k, v] of Object.entries(c.reactions ?? {})) {
            if (k === "total_count" || typeof v !== "number" || v <= 0) continue;
            counts[k] = v;
            totals[k] = (totals[k] ?? 0) + v;
          }
          comments.push({
            kind: "inline",
            commentId: c.id,
            url: c.html_url ?? "",
            ...(typeof c.path === "string" ? { file: c.path } : {}),
            ...(typeof c.line === "number" ? { line: c.line } : typeof c.original_line === "number" ? { line: c.original_line } : {}),
            excerpt: c.body.replace(/\s+/g, " ").trim().slice(0, 300),
            counts,
          });
        }
      } catch {
        // Inline reactions are best-effort too.
      }
    }
    return { comments, totals, replies };
  } catch {
    // Signal is best-effort; an API failure is not a review failure.
    return { comments: [], totals: {} };
  }
}
