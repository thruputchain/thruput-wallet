/**
 * Pick the word positions (0-based, ascending) that the user must type to
 * show that they wrote down the phrase.
 */
export function pickConfirmPositions(
  wordCount: number,
  count = 3,
  random: () => number = Math.random,
): number[] {
  const positions = new Set<number>();
  while (positions.size < Math.min(count, wordCount))
    positions.add(Math.floor(random() * wordCount));
  return [...positions].sort((a, b) => a - b);
}

/** Whether the typed words match the phrase at the given positions. */
export function confirmsPhrase(
  words: readonly string[],
  positions: readonly number[],
  answers: readonly string[],
): boolean {
  return positions.every(
    (position, i) => answers[i]?.trim().toLowerCase() === words[position],
  );
}
