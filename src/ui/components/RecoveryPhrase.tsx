/** A recovery phrase as a numbered grid of words. */
export function RecoveryPhrase({ words }: { words: readonly string[] }) {
  return (
    <ol
      className="grid grid-cols-2 gap-x-4 gap-y-1.5 rounded-lg bg-surface p-3 font-mono text-sm/5"
      aria-label="Recovery phrase"
    >
      {words.map((word, i) => (
        <li key={i} className="flex gap-2">
          <span className="w-5 text-right text-muted-foreground tabular-nums">
            {i + 1}
          </span>
          <span className="text-foreground">{word}</span>
        </li>
      ))}
    </ol>
  );
}
