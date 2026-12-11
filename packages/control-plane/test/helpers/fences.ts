// The lines of a prompt or a GitHub post that sit outside every quote: what a reader takes as the writer's own words.
// A quote opens with a line of three or more backticks and `text`, and closes with the same backticks alone.
export function outsideFences(text: string): string[] {
  const out: string[] = [];
  let fence: string | null = null;
  for (const line of text.split('\n')) {
    if (fence !== null) { if (line === fence) fence = null; continue; }
    const m = /^(`{3,})text$/.exec(line);
    if (m) { fence = m[1]!; continue; }
    out.push(line);
  }
  return out;
}
