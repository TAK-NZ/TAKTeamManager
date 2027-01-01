/**
 * An email address (or a username that is one) in a narrow card: it may wrap after the `@`, and breaks inside a word
 * only when a part of it is still wider than the card. A value without an `@` is shown as it is.
 */
export default function BreakableAddress({ value }) {
  const at = value?.indexOf('@') ?? -1
  if (at < 0) return value ?? null
  return (
    <>
      {value.slice(0, at + 1)}
      <wbr />
      {value.slice(at + 1)}
    </>
  )
}
