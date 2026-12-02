import { getFreeChatModelIds } from "./llm.ts";

const rankingsPage = "https://www.cheaperinference.com/model-rankings?type=text";

async function getTokenRanks(): Promise<Map<string, number>> {
  const response = await fetch(rankingsPage, { signal: AbortSignal.timeout(15_000) });
  if (!response.ok) throw new Error(`Cheaper Inference rankings returned HTTP ${response.status}`);

  // The public page renders its 24-hour token-volume ranking as an accessible table.
  const row = '[role="table"][aria-label="Model ranking for 24h"] [role="row"]';
  const ranks = new Map<string, number>();
  let rankText = "";
  const rewriter = new HTMLRewriter()
    .on(row, { element() { rankText = ""; } })
    .on(`${row} > [role="cell"]:first-child`, { text(chunk) { rankText += chunk.text; } })
    .on(`${row} [role="cell"] a[href]`, {
      element(link) {
        const url = new URL(link.getAttribute("href")!, rankingsPage);
        const rank = Number(rankText.trim());
        if (Number.isSafeInteger(rank) && rank > 0 && url.pathname.startsWith("/models/")) {
          ranks.set(decodeURIComponent(url.pathname.slice("/models/".length)), rank);
        }
      },
    });
  await rewriter.transform(response).arrayBuffer();
  if (!ranks.size) throw new Error(`Could not read the 24-hour token rankings from ${rankingsPage}`);
  return ranks;
}

export async function rankedFreeModels() {
  const [ids, ranks] = await Promise.all([getFreeChatModelIds(), getTokenRanks()]);
  return ids.map(id => ({ id, tokenRank24h: ranks.get(id) ?? null })).sort((a, b) =>
    (a.tokenRank24h ?? Infinity) - (b.tokenRank24h ?? Infinity) || a.id.localeCompare(b.id)
  );
}
